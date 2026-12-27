import { Mastra } from "@mastra/core/mastra";
import {
  createStep,
  createWorkflow,
  type WorkflowFinishCallbackResult,
  type WorkflowRunState,
} from "@mastra/core/workflows";
import { PostgresStoreVNext } from "@mastra/pg";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { overturePipelineName } from "../src/application/configurations/overture-configuration.ts";
import type { ScheduledPipelineKey } from "../src/application/configurations/pipeline-configuration.ts";
import {
  createPipelineScheduleWorkflow,
  type PipelineScheduleFailure,
} from "../src/infrastructure/mastra/pipeline-schedule-workflow.ts";
import { RegionalPipeline, regionalPipelineRunId } from "../src/infrastructure/mastra/regional-pipeline.ts";
import { withPipelineOwnership } from "../src/infrastructure/postgresql/pipeline-ownership.ts";

const firstRegion = "0199c19a-0000-7000-8000-000000000001";
const secondRegion = "0199c19a-0000-7000-8000-000000000002";
const occupiedRegion = "0199c19a-0000-7000-8000-000000000003";
const lostRegion = "0199c19a-0000-7000-8000-000000000004";
const scheduleId = "wf_providers-pipeline-schedule";

const PipelineInputSchema = z.tuple([z.string(), z.string()]);
const PipelineOutputSchema = z.object({});

let database: DatabaseEnvironment;
let connectionString: string;
let ownershipPool: pg.Pool;
let competitorPool: pg.Pool;
const instances: Mastra[] = [];

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  connectionString = database.connectionUrl("providers_loader_login");
  ownershipPool = new pg.Pool({ connectionString, max: 4 });
  competitorPool = new pg.Pool({ connectionString, max: 2 });
}, 300000);

afterEach(async () =>
{
  for (const instance of instances.splice(0)) await instance.shutdown();
});

afterAll(async () =>
{
  await Promise.all([ownershipPool.end(), competitorPool.end()]);
  await database.stop();
}, 300000);

interface Recovery
{
  readonly settled: (admission: unknown) => Promise<boolean>;
  readonly recover: (requestId: string) => Promise<never>;
}

interface FixtureOptions
{
  readonly due: ReadonlyMap<string, ScheduledPipelineKey>;
  readonly scheduling?: boolean;
  readonly recovery?: Recovery;
  readonly attempted?: string[];
}

/** One scheduler instance over the shared storage: a source workflow that only records which region it ran for. */
function fixture(options: FixtureOptions)
{
  const executions: string[] = [];
  const dispatches: WorkflowFinishCallbackResult[] = [];
  const failures: PipelineScheduleFailure[] = [];
  const build = () =>
  {
    const acquire = createStep({
      id: "acquire-source",
      inputSchema: PipelineInputSchema,
      outputSchema: PipelineOutputSchema,
      execute: ({ inputData, abortSignal }) =>
      {
        abortSignal.throwIfAborted();
        options.attempted?.push(`${inputData[0]}:${inputData[1]}`);
        executions.push(inputData[0]);
        return Promise.resolve({});
      },
    });
    const workflow = createWorkflow({
      id: overturePipelineName,
      inputSchema: PipelineInputSchema,
      outputSchema: PipelineOutputSchema,
      retryConfig: { attempts: 0, delay: 0 },
    }).then(acquire).commit();
    const schedule = createPipelineScheduleWorkflow(
      [{
        pipelineName: overturePipelineName,
        workflow,
        due: () => Promise.resolve(options.due),
        recover: options.recovery === undefined
          ? (requestId: string, regionId: string) =>
            new RegionalPipeline(workflow, ownershipPool, regionId, overturePipelineName).restart(requestId)
          : (requestId: string) =>
            options.recovery?.recover(requestId) ?? Promise.reject(new Error("No recovery")),
        ...(options.recovery === undefined ? {} : { settled: options.recovery.settled }),
      }],
      ownershipPool,
      (failure) => void failures.push(failure),
    );
    schedule.options.onFinish = (result) =>
    {
      dispatches.push(result);
    };
    const storage = new PostgresStoreVNext({
      id: "providers",
      schemaName: "services_providers",
      disableInit: true,
      connectionString,
      observability: { connectionString, schemaName: "services_providers" },
    });
    const mastra = new Mastra({
      storage,
      workflows: { source: workflow, schedule },
      logger: false,
      recovery: { workflows: "off" },
      notifications: { dispatch: { enabled: false } },
      scheduler: { tickIntervalMs: 60000 },
      ...(options.scheduling === true ? {} : { workers: false }),
    });
    instances.push(mastra);
    return { workflow, schedule, storage, mastra };
  };
  return { ...build(), replica: build, executions, dispatches, failures };
}

type ScheduleFixture = ReturnType<typeof fixture>;

/** Persists a run that is still `running` with an expired lease, as a killed process leaves it. */
async function loseRun(
  value: ScheduleFixture,
  slot: string,
  admission: Record<string, unknown>,
): Promise<void>
{
  const store = await value.storage.getStore("workflows");
  if (store === undefined) throw new Error("Native workflow storage required");
  // The native context types its retained input as an intersection no object literal satisfies.
  const context: WorkflowRunState["context"] = {};
  Object.defineProperty(context, "input", { value: admission, enumerable: true });
  const runId = regionalPipelineRunId(overturePipelineName, lostRegion, slot);
  await store.persistWorkflowSnapshot({
    workflowName: value.workflow.id,
    runId,
    resourceId: lostRegion,
    snapshot: {
      runId,
      status: "running",
      value: {},
      context,
      activePaths: [],
      activeStepsPath: {},
      serializedStepGraph: [],
      suspendedPaths: {},
      resumeLabels: {},
      waitingPaths: {},
      timestamp: Date.now(),
    },
  });
}

describe("native pipeline scheduling under regional ownership", () =>
{
  it("claims a due fire once across two scheduler instances", async () =>
  {
    const value = fixture({
      due: new Map([["stable-slot", { regionId: firstRegion, mode: "LIVE" }]]),
      scheduling: true,
    });
    const replica = value.replica();
    const schedules = await value.storage.getStore("schedules");
    if (schedules === undefined) throw new Error("Native schedule store required");
    await value.mastra.registerDeclarativeSchedules(schedules);
    // startWorkers performs an immediate tick. Keep registration out of the measured fire window.
    await schedules.updateSchedule(scheduleId, { nextFireAt: Date.now() + 3600000 });
    await value.mastra.startWorkers();
    await replica.mastra.startWorkers();
    const firstScheduler = value.mastra.scheduler;
    const secondScheduler = replica.mastra.scheduler;
    if (firstScheduler === undefined || secondScheduler === undefined)
    {
      throw new Error("Native schedulers required");
    }
    const due = Date.now() - 1000;
    await schedules.updateSchedule(scheduleId, { nextFireAt: due });
    await Promise.all([firstScheduler.tick(), secondScheduler.tick()]);
    const runId = `sched_${scheduleId}_${String(due)}`;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline)
    {
      if (value.dispatches.some((result) => result.runId === runId)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(value.dispatches.filter((result) => result.runId === runId).map((result) => result.status))
      .toEqual(["success"]);
    expect(value.executions).toEqual([firstRegion]);
    // The next ticks, with nothing due again, run nothing more.
    await schedules.updateSchedule(scheduleId, { nextFireAt: Date.now() + 3600000 });
    await Promise.all([firstScheduler.tick(), secondScheduler.tick()]);
    expect(value.executions).toEqual([firstRegion]);
  }, 60000);

  it("keeps due order across Regions", async () =>
  {
    const attempted: string[] = [];
    const value = fixture({
      due: new Map([
        ["first-live", { regionId: secondRegion, mode: "LIVE" }],
        ["second-live", { regionId: firstRegion, mode: "LIVE" }],
      ]),
      attempted,
    });
    const run = await value.schedule.createRun({ runId: "order" });
    expect((await run.start({ inputData: {} })).status).toBe("success");
    expect(attempted).toEqual([`${secondRegion}:LIVE`, `${firstRegion}:LIVE`]);
  });

  it("defers an occupied region without creating source work and admits it on a later fire", async () =>
  {
    const value = fixture({ due: new Map([["busy-slot", { regionId: occupiedRegion, mode: "LIVE" }]]) });
    await withPipelineOwnership(competitorPool, occupiedRegion, overturePipelineName, async () =>
    {
      const run = await value.schedule.createRun({ runId: "blocked-fire" });
      expect((await run.start({ inputData: {} })).status).toBe("success");
      expect(value.executions).toEqual([]);
      expect(
        await value.workflow.getWorkflowRunById(
          regionalPipelineRunId(overturePipelineName, occupiedRegion, "busy-slot"),
        ),
      ).toBeNull();
    });
    const next = await value.schedule.createRun({ runId: "next-fire" });
    expect((await next.start({ inputData: {} })).status).toBe("success");
    expect(value.executions).toEqual([occupiedRegion]);
  });

  // Last: a lost run it leaves behind is listed by every later tick of this pipeline.
  it("resumes a lost run only while the receipt of its retained admission is still missing", async () =>
  {
    const admission = { regionId: lostRegion, fingerprint: "retained" };
    const settledWith: unknown[] = [];
    const recovered: string[] = [];
    let receiptRecorded = true;
    const value = fixture({
      due: new Map(),
      recovery: {
        settled: (retained) =>
        {
          settledWith.push(retained);
          return Promise.resolve(receiptRecorded);
        },
        recover: (requestId) =>
        {
          recovered.push(requestId);
          // The call itself is the evidence; the tick reports this refusal instead of running source work.
          return Promise.reject(new Error("recovery attempted"));
        },
      },
    });
    const tick = async (id: string) =>
      (await value.schedule.createRun({ runId: id })).start({ inputData: {} });
    const statusOf = async (slot: string) =>
      (await value.workflow.getWorkflowRunById(regionalPipelineRunId(overturePipelineName, lostRegion, slot)))
        ?.status;
    await loseRun(value, "recorded", admission);
    expect((await tick("tick-recorded")).status).toBe("success");
    expect(settledWith).toEqual([admission]);
    expect(recovered).toEqual([]);
    // The settled run is closed, so it is neither listed again nor asked about again on later ticks.
    expect(await statusOf("recorded")).toBe("canceled");
    expect((await tick("tick-again")).status).toBe("success");
    expect(settledWith).toEqual([admission]);
    receiptRecorded = false;
    await loseRun(value, "missing", admission);
    expect((await tick("tick-missing")).status).toBe("failed");
    expect(recovered).toEqual(["missing"]);
    // The failed tick names the region, the run and the cause that its aggregate hides.
    expect(value.failures).toEqual([{
      pipelineName: overturePipelineName,
      regionId: lostRegion,
      runId: regionalPipelineRunId(overturePipelineName, lostRegion, "missing"),
      error: new Error("recovery attempted"),
    }]);
  });
});
