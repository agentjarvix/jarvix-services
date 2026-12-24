import { compareOvertureReleases } from "@jarvix/ingestion-kit/overture-contract";
import { withPostgreSqlOwnership } from "@jarvix/ingestion-kit/ownership";
import { type AnyWorkflow, createStep, createWorkflow } from "@mastra/core/workflows";
import type pg from "pg";
import { z } from "zod";
import {
  overtureDivisionsWorkflowId,
  pinOvertureBridgeStepId,
  publishOvertureDivisionsStepId,
} from "../../application/overture/overture-divisions-contract.ts";
import type { OvertureDivisionsSource } from "../overture/overture-divisions-source.ts";
import type { PostgreSqlRegions } from "../postgresql/catalog/postgresql-regions.ts";

const overtureCatalogUrl = "https://stac.overturemaps.org/catalog.json";
const ScheduleSchema = z.strictObject({});

export function createOvertureDivisionsScheduleWorkflow(
  workflow: AnyWorkflow,
  regions: PostgreSqlRegions,
  source: Pick<OvertureDivisionsSource, "releases">,
  ownershipPool: pg.Pool,
  admissionOpen: () => boolean,
  shutdown: AbortSignal,
)
{
  const tracingOptions = { hideInput: true, hideOutput: true };
  const dispatch = createStep({
    id: "dispatch-overture-divisions",
    inputSchema: ScheduleSchema,
    outputSchema: ScheduleSchema,
    execute: async ({ abortSignal }) =>
    {
      if (!admissionOpen()) return {};
      await withPostgreSqlOwnership(
        ownershipPool,
        ["cities-of-world", overtureDivisionsWorkflowId],
        async (ownershipSignal) =>
        {
          const signal = AbortSignal.any([abortSignal, ownershipSignal, shutdown]);
          signal.throwIfAborted();
          const latest = (await source.releases(overtureCatalogUrl, signal)).at(-1);
          if (latest === undefined) throw new Error("Overture catalog has no releases");
          const published = await regions.readOvertureRelease();
          if (!admissionOpen() || (published !== null && compareOvertureReleases(latest, published) <= 0))
          {
            return;
          }
          const storage = await workflow.mastra?.getStorage()?.getStore("workflows");
          if (storage === undefined || !await storage.supportsRunFencing())
          {
            throw new Error("Native workflow ownership storage is required for Overture Divisions");
          }
          const runId = `${overtureDivisionsWorkflowId}:${latest}`;
          const owner = await storage.getRunOwnership({ runId });
          if (owner?.leaseExpiresAt && owner.leaseExpiresAt.getTime() > Date.now()) return;
          const previous = await workflow.getWorkflowRunById(runId);
          const snapshot = previous === null ? null : await storage.loadWorkflowSnapshot({
            workflowName: overtureDivisionsWorkflowId,
            runId,
          });
          const run = await workflow.createRun({ runId });
          let cancellation: Promise<void> | undefined;
          const cancel = (): void =>
          {
            cancellation = run.cancel();
            void cancellation.catch(() => undefined);
          };
          signal.addEventListener("abort", cancel, { once: true });
          try
          {
            signal.throwIfAborted();
            const result = previous === null || previous.status === "pending"
              ? await run.start({ inputData: { release: latest }, tracingOptions })
              : previous.status === "running" || previous.status === "waiting"
              ? await run.restart({ tracingOptions })
              : await run.timeTravel({
                tracingOptions,
                step: snapshot?.context[pinOvertureBridgeStepId]?.status === "success"
                  ? publishOvertureDivisionsStepId
                  : pinOvertureBridgeStepId,
              });
            if (result.status !== "success")
            {
              throw new Error(`Overture Divisions reload ended with ${result.status}`, {
                cause: result.status === "failed" ? result.error : undefined,
              });
            }
          }
          finally
          {
            signal.removeEventListener("abort", cancel);
            await cancellation;
          }
        },
      );
      return {};
    },
  });
  return createWorkflow({
    id: "overture-divisions-daily",
    inputSchema: ScheduleSchema,
    outputSchema: ScheduleSchema,
    retryConfig: { attempts: 0, delay: 0 },
    options: { shouldPersistSnapshot: () => false },
    schedule: { cron: "0 0 * * *", timezone: "UTC", inputData: {} },
  }).then(dispatch).commit();
}
