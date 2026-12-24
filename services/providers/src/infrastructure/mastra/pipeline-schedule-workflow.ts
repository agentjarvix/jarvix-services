import type { WorkflowRun } from "@mastra/core/storage";
import { type AnyWorkflow, createStep, createWorkflow } from "@mastra/core/workflows";
import type pg from "pg";
import { z } from "zod";
import {
  PipelineConfiguration,
  type ScheduledPipelineKey,
} from "../../application/configurations/pipeline-configuration.ts";
import { RegionalPipeline, regionalPipelineRequestId, regionalPipelineRunId } from "./regional-pipeline.ts";

export interface PipelineScheduleBinding
{
  readonly pipelineName: string;
  readonly workflow: AnyWorkflow;
  readonly due: (now: Date, signal: AbortSignal) => Promise<ReadonlyMap<string, ScheduledPipelineKey>>;
  readonly recover: (requestId: string, regionId: string) => ReturnType<RegionalPipeline["restart"]>;
  /** Re-reads, under regional ownership, whether the selected work still lacks its receipt. */
  readonly settled?: (admission: unknown) => Promise<boolean>;
}

/** Where a tick failed: the aggregate that ends it drops the region and run, so each failure is reported first. */
export interface PipelineScheduleFailure
{
  readonly pipelineName: string;
  readonly regionId?: string;
  readonly runId?: string;
  readonly error: unknown;
}

export type ReportScheduleFailure = (failure: PipelineScheduleFailure) => void;

type ScheduledPipelineWork = readonly [requestId: string, key: ScheduledPipelineKey];

interface ScheduledRegionWork
{
  readonly regionId: string;
  readonly work: readonly ScheduledPipelineWork[];
  readonly recoveries: readonly WorkflowRun[];
}

type ExecuteScheduledRegion = () => Promise<boolean>;

const PipelineScheduleSchema = z.strictObject({});

/** Native scheduler fires execute in Ingester; source work stays under regional ownership until it ends. */
export function createPipelineScheduleWorkflow(
  bindings: readonly PipelineScheduleBinding[],
  ownershipPool: pg.Pool,
  reportFailure: ReportScheduleFailure,
  admissionOpen: () => boolean = () => true,
)
{
  const dispatch = createStep({
    id: "dispatch-regional-pipelines",
    inputSchema: PipelineScheduleSchema,
    outputSchema: PipelineScheduleSchema,
    execute: async ({ abortSignal }) =>
    {
      if (!admissionOpen()) return {};
      const now = new Date();
      const dispatchBinding = async (binding: PipelineScheduleBinding): Promise<void> =>
      {
        const regions: ExecuteScheduledRegion[] = [];
        const failures: unknown[] = [];
        abortSignal.throwIfAborted();
        const store = await binding.workflow.mastra?.getStorage()?.getStore("workflows");
        if (store === undefined || !await store.supportsRunFencing())
        {
          throw new Error("Native workflow ownership storage is required for scheduled pipelines");
        }
        const recoveries = new Map<string, WorkflowRun[]>();
        const occupied = new Set<string>();
        for (const status of ["running", "waiting"] as const)
        {
          let page = 0;
          for (;;)
          {
            abortSignal.throwIfAborted();
            const active = await store.listWorkflowRuns({
              workflowName: PipelineConfiguration.schema.shape.pipelineName.parse(binding.workflow.id),
              status,
              page,
              perPage: 25,
            });
            for (const run of active.runs)
            {
              const regionId = PipelineConfiguration.schema.shape.regionId.parse(run.resourceId);
              regionalPipelineRequestId(run.runId, binding.pipelineName, regionId);
              const owner = await store.getRunOwnership({ runId: run.runId });
              if (
                owner?.leaseExpiresAt !== undefined && owner.leaseExpiresAt !== null
                && owner.leaseExpiresAt.getTime() > now.getTime()
              )
              {
                occupied.add(regionId);
                continue;
              }
              const group = recoveries.get(regionId) ?? [];
              group.push(run);
              recoveries.set(regionId, group);
            }
            page++;
            if (page * 25 >= active.total) break;
          }
        }
        let due: ReadonlyMap<string, ScheduledPipelineKey>;
        try
        {
          due = await binding.due(now, abortSignal);
        }
        catch (error)
        {
          abortSignal.throwIfAborted();
          reportFailure({ pipelineName: binding.pipelineName, error });
          failures.push(error);
          due = new Map();
        }
        const grouped = new Map<string, ScheduledPipelineWork[]>();
        for (const work of due)
        {
          const regionId = work[1].regionId;
          const group = grouped.get(regionId) ?? [];
          group.push(work);
          grouped.set(regionId, group);
        }
        const assignments: ScheduledRegionWork[] = [...new Set([...recoveries.keys(), ...grouped.keys()])]
          .map((
            regionId,
          ) => ({
            regionId,
            work: grouped.get(regionId) ?? [],
            recoveries: recoveries.get(regionId) ?? [],
          }));
        for (const assignment of assignments)
        {
          const { regionId } = assignment;
          if (occupied.has(regionId)) continue;
          let currentRunId: string | undefined;
          const executeRegion = async (): Promise<boolean> =>
          {
            const pipeline = new RegionalPipeline(
              binding.workflow,
              ownershipPool,
              regionId,
              binding.pipelineName,
            );
            const recovered = new Set<string>();
            for (
              const previous of [...assignment.recoveries].sort((first, second) =>
                first.createdAt.getTime() - second.createdAt.getTime()
              )
            )
            {
              abortSignal.throwIfAborted();
              if (!admissionOpen()) return false;
              currentRunId = previous.runId;
              const requestId = regionalPipelineRequestId(previous.runId, binding.pipelineName, regionId);
              // A lost run whose receipt another run already recorded has nothing left to resume: it is closed so
              // no later tick lists it again.
              const retained = binding.settled === undefined
                ? null
                : await binding.workflow.getWorkflowRunById(previous.runId);
              if (
                binding.settled !== undefined && retained !== null && await binding.settled(retained.payload)
              )
              {
                await pipeline.cancel(requestId);
                continue;
              }
              const result = await binding.recover(requestId, regionId);
              if (result.status === "busy") return false;
              if (result.value.status !== "success")
              {
                const failure = new Error(
                  `Recovered ${binding.pipelineName} did not complete successfully: ${result.value.status}`,
                );
                if (result.value.status === "failed") failure.cause = result.value.error;
                throw failure;
              }
              recovered.add(requestId);
            }
            for (const [requestId, key] of assignment.work)
            {
              if (recovered.has(requestId)) continue;
              abortSignal.throwIfAborted();
              if (!admissionOpen()) return false;
              currentRunId = regionalPipelineRunId(binding.pipelineName, key.regionId, requestId);
              const previous = await binding.workflow.getWorkflowRunById(currentRunId);
              // Completed slots stay authoritative in the pipeline; a tick never copies their receipts.
              if (previous?.status === "success" || previous?.status === "failed") continue;
              const inputData = key.inputData ?? [key.regionId, key.mode];
              const settled = binding.settled;
              const result = settled === undefined
                ? await pipeline.start(requestId, { inputData })
                : await pipeline.startUnlessSettled(requestId, { inputData }, () => settled(inputData));
              if (result.status === "busy") break;
              // Another run recorded the receipt while this tick waited: nothing is left to start.
              if (result.value === null) continue;
              if (result.value.status !== "success")
              {
                const failure = new Error(
                  `Scheduled ${binding.pipelineName} did not complete successfully: ${result.value.status}`,
                );
                if (result.value.status === "failed") failure.cause = result.value.error;
                throw failure;
              }
            }
            return false;
          };
          // The aggregate that ends a tick drops which region and run failed; name them before it is built.
          const execute = async (): Promise<boolean> =>
          {
            try
            {
              return await executeRegion();
            }
            catch (error)
            {
              reportFailure({
                pipelineName: binding.pipelineName,
                regionId,
                ...(currentRunId === undefined ? {} : { runId: currentRunId }),
                error,
              });
              throw error;
            }
          };
          regions.push(execute);
        }
        // Observe every admitted run even when another region fails.
        const results = await Promise.allSettled(regions.map((execute) => execute()));
        for (const result of results)
        {
          if (result.status === "rejected") failures.push(result.reason);
        }
        if (failures.length > 0)
        {
          throw new AggregateError(failures, `Scheduled ${binding.pipelineName} failed`);
        }
      };
      const results = await Promise.allSettled(bindings.map((binding) => dispatchBinding(binding)));
      const failures: unknown[] = [];
      for (const result of results)
      {
        if (result.status === "rejected") failures.push(result.reason);
      }
      if (failures.length > 0) throw new AggregateError(failures, "Scheduled ingestion pipelines failed");
      return {};
    },
  });
  return createWorkflow({
    id: "providers-pipeline-schedule",
    inputSchema: PipelineScheduleSchema,
    outputSchema: PipelineScheduleSchema,
    retryConfig: { attempts: 0, delay: 0 },
    // A repeated fire redispatches through durable pipeline roots and their regional ownership.
    options: { shouldPersistSnapshot: () => false },
    schedule: { cron: "* * * * * *", timezone: "UTC", inputData: {} },
  }).then(dispatch).commit();
}
