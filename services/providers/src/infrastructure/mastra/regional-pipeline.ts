import type { AnyWorkflow } from "@mastra/core/workflows";
import type pg from "pg";
import { z } from "zod";
import { PipelineConfiguration } from "../../application/configurations/pipeline-configuration.ts";
import { ProviderSourceRequestSchema } from "../../application/providers/provider-write-contract.ts";
import { type PipelineOwnershipResult, withPipelineOwnership } from "../postgresql/pipeline-ownership.ts";

type NativePipelineRun = Awaited<ReturnType<AnyWorkflow["createRun"]>>;

type NativePipelineResult = Awaited<ReturnType<NativePipelineRun["start"]>>;

type NativePipelineStart = Parameters<NativePipelineRun["start"]>[0];

type NativePipelineResume = Parameters<NativePipelineRun["resume"]>[0];

type NativePipelineRestart = Parameters<NativePipelineRun["restart"]>[0];

type NativePipelineTimeTravel = Parameters<NativePipelineRun["timeTravel"]>[0];

const RegionalPipelineRunKeySchema = z.tuple([
  PipelineConfiguration.schema.shape.pipelineName,
  PipelineConfiguration.schema.shape.regionId,
  ProviderSourceRequestSchema.shape.requestId,
]);

export function regionalPipelineRunId(pipelineName: string, regionId: string, requestId: string): string
{
  if (requestId.trim() === "") throw new Error("Pipeline request identity is required");
  return JSON.stringify(RegionalPipelineRunKeySchema.parse([
    pipelineName,
    regionId.toLowerCase(),
    requestId,
  ]));
}

/** Decodes only the key produced by this adapter, bound to the same pipeline and region. */
export function regionalPipelineRequestId(runId: string, pipelineName: string, regionId: string): string
{
  const serialized: unknown = JSON.parse(runId);
  const [retainedPipeline, retainedRegion, requestId] = RegionalPipelineRunKeySchema.parse(serialized);
  if (retainedPipeline !== pipelineName || retainedRegion !== regionId.toLowerCase())
  {
    throw new Error("Stored pipeline run identity does not match its regional ownership");
  }
  return requestId;
}

/** Native runs remain Mastra-owned; this boundary acquires regional ownership for every entry. */
export class RegionalPipeline
{
  constructor(
    private readonly workflow: AnyWorkflow,
    private readonly ownershipPool: pg.Pool,
    private readonly regionId: string,
    private readonly pipelineName: string,
  )
  {
    if (workflow.mastra?.recoveryConfig.workflows !== "off")
    {
      throw new Error("Regional pipelines require automatic workflow recovery to be disabled");
    }
  }

  async start(
    requestId: string,
    options: NativePipelineStart,
  ): Promise<PipelineOwnershipResult<NativePipelineResult>>
  {
    const result = await this.startUnlessSettled(requestId, options, () => Promise.resolve(false));
    if (result.status === "busy") return result;
    if (result.value === null) throw new Error("Unconditional pipeline start returned no run");
    return { status: result.status, value: result.value };
  }

  /**
   * Starts only if the work is still needed once ownership is held: a dispatch that selected it earlier may have
   * waited while the previous run of the region finished and recorded its receipt.
   */
  async startUnlessSettled(
    requestId: string,
    options: NativePipelineStart,
    settled: () => Promise<boolean>,
  ): Promise<PipelineOwnershipResult<NativePipelineResult | null>>
  {
    return this.execute(requestId, async (run) =>
    {
      if (await settled()) return null;
      const previous = await this.workflow.getWorkflowRunById(run.runId);
      if (previous?.status === "success") return run.restart();
      if (previous?.status !== "pending" && previous !== null)
      {
        throw new Error("An existing pipeline run requires explicit restart or resume");
      }
      return run.start(options);
    });
  }

  /** Closes a run nobody executes any more, under ownership so no live process still runs it. */
  async cancel(requestId: string): Promise<PipelineOwnershipResult<null>>
  {
    return this.execute(requestId, async (run) =>
    {
      await run.cancel();
      return null;
    });
  }

  async restart(
    requestId: string,
    options?: NativePipelineRestart,
  ): Promise<PipelineOwnershipResult<NativePipelineResult>>
  {
    return this.execute(requestId, (run) => run.restart(options));
  }

  async resume(
    requestId: string,
    options: NativePipelineResume,
  ): Promise<PipelineOwnershipResult<NativePipelineResult>>
  {
    return this.execute(requestId, (run) => run.resume(options));
  }

  async timeTravel(
    requestId: string,
    options: NativePipelineTimeTravel,
  ): Promise<PipelineOwnershipResult<NativePipelineResult>>
  {
    return this.execute(requestId, (run) => run.timeTravel(options));
  }

  private async execute<Result extends NativePipelineResult | null>(
    requestId: string,
    operation: (run: NativePipelineRun) => Promise<Result>,
  ): Promise<PipelineOwnershipResult<Result>>
  {
    const runId = regionalPipelineRunId(this.pipelineName, this.regionId, requestId);
    return withPipelineOwnership(this.ownershipPool, this.regionId, this.pipelineName, async (signal) =>
    {
      signal.throwIfAborted();
      const run = await this.workflow.createRun({ runId, resourceId: this.regionId });
      signal.throwIfAborted();
      let cancellation: Promise<void> | undefined;
      const onOwnershipLost = (): void =>
      {
        cancellation = run.cancel();
        // Observe immediately; the same rejection is awaited at this boundary below.
        void cancellation.catch(() => undefined);
      };
      signal.addEventListener("abort", onOwnershipLost, { once: true });
      try
      {
        signal.throwIfAborted();
        return await operation(run);
      }
      finally
      {
        signal.removeEventListener("abort", onOwnershipLost);
        await cancellation;
      }
    });
  }
}
