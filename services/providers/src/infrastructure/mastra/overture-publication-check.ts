import { compareOvertureReleases } from "@agentjarvix/sdk/overture";
import { withPostgreSqlOwnership } from "@agentjarvix/sdk/ownership";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import type pg from "pg";
import { z } from "zod";
import { OvertureAdmissionSchema } from "../../application/configurations/overture-configuration.ts";
import type { IOvertureSource } from "../../application/overture/overture-source-contract.ts";

const PublicationSchema = OvertureAdmissionSchema.shape.publication;
const CheckInputSchema = z.strictObject({ catalogUrl: z.url() });
const CompletedCheckStepSchema = z.object({ output: PublicationSchema });

/** A native run per interval shares its captured publication across processes and cities. */
export function createOverturePublicationCheck(source: Pick<IOvertureSource, "releases" | "publication">)
{
  const check = createStep({
    id: "check-overture-publication",
    inputSchema: CheckInputSchema,
    outputSchema: PublicationSchema,
    execute: async ({ inputData, abortSignal }) =>
    {
      const release = [...await source.releases(inputData.catalogUrl, abortSignal)].sort(
        compareOvertureReleases,
      ).at(-1);
      if (release === undefined) throw new Error("Overture catalog has no release");
      const publication = await source.publication(inputData.catalogUrl, release, abortSignal);
      if (publication.release !== release) throw new Error("Overture publication identity changed");
      return PublicationSchema.parse(publication);
    },
  });
  return createWorkflow({
    id: "overture-publication-check",
    inputSchema: CheckInputSchema,
    outputSchema: PublicationSchema,
    retryConfig: { attempts: 0, delay: 0 },
  }).then(check).commit();
}

export async function readScheduledOverturePublication(
  workflow: ReturnType<typeof createOverturePublicationCheck>,
  ownershipPool: pg.Pool,
  catalogUrl: string,
  intervalSeconds: number,
  now: Date,
  shutdown: AbortSignal,
): Promise<z.output<typeof PublicationSchema> | null>
{
  const slot = Math.floor(now.getTime() / (intervalSeconds * 1000));
  const runId = `${workflow.id}:${String(slot)}`;
  const result = await withPostgreSqlOwnership(
    ownershipPool,
    ["jarvix-pipeline", workflow.id],
    async (ownershipSignal) =>
    {
      const signal = AbortSignal.any([shutdown, ownershipSignal]);
      signal.throwIfAborted();
      const previous = await workflow.getWorkflowRunById(runId);
      if (previous !== null)
      {
        if (previous.status !== "success") return null;
        const step = CompletedCheckStepSchema.parse(previous.steps?.["check-overture-publication"]);
        return step.output;
      }
      const run = await workflow.createRun({ runId });
      // The check is a nested native run: cancelling it is what stops its requests when this caller is aborted.
      let cancellation: Promise<void> | undefined;
      const cancel = (): void =>
      {
        cancellation = run.cancel();
        void cancellation.catch(() => undefined);
      };
      signal.addEventListener("abort", cancel, { once: true });
      let checked: Awaited<ReturnType<typeof run.start>>;
      try
      {
        signal.throwIfAborted();
        checked = await run.start({ inputData: { catalogUrl } });
      }
      finally
      {
        signal.removeEventListener("abort", cancel);
        await cancellation;
      }
      signal.throwIfAborted();
      if (checked.status !== "success")
      {
        throw new Error(`Overture publication check ended with ${checked.status}`, {
          cause: checked.status === "failed" ? checked.error : undefined,
        });
      }
      return PublicationSchema.parse(checked.result);
    },
  );
  return result.status === "busy" ? null : result.value;
}
