import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import pino from "pino";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import {
  overturePipelineName,
  overtureProducerVersion,
} from "../src/application/configurations/overture-configuration.ts";
import type { ScheduledPipelineKey } from "../src/application/configurations/pipeline-configuration.ts";
import type {
  ConfirmedOvertureBatch,
  OvertureBatchInput,
} from "../src/application/overture/overture-batch.ts";
import { OvertureLoadLoop } from "../src/application/overture/overture-load-loop.ts";
import { scanOvertureRegion } from "../src/application/overture/overture-region-scan.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlOvertureScanProgress } from "../src/infrastructure/postgresql/overture-scan-progress.ts";
import { withPipelineOwnership } from "../src/infrastructure/postgresql/pipeline-ownership.ts";
import { PostgreSqlPipelineStore } from "../src/infrastructure/postgresql/pipeline-store.ts";
import { fixtureAdmission } from "./support/overture-city-input-fixture.ts";
import { uuidV7 } from "./support/uuid-v7.ts";

let environment: DatabaseEnvironment;
let pool: pg.Pool;
let database: Kysely<DB>;
const logger = pino({ enabled: false });

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  pool = new pg.Pool({ connectionString: environment.connectionUrl("providers_loader_login"), max: 8 });
  database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
  });
}, 300000);

afterAll(async () =>
{
  await database.destroy();
  await environment.stop();
}, 300000);

const confirmed = (
  scanned: number,
  nextCursor: ConfirmedOvertureBatch["nextCursor"],
): ConfirmedOvertureBatch => ({
  nextCursor,
  scanned,
  skipped: 0,
  submitted: scanned,
  refusals: [],
});

/** A city with its configuration row, as the owner would add it, and the input a scan of it reads. */
async function city(fingerprint = "a".repeat(64))
{
  const regionId = uuidV7();
  await database.insertInto("pipelineConfiguration").values({
    regionId,
    pipelineName: overturePipelineName,
    parameters: {},
  }).execute();
  return { ...fixtureAdmission, regionId, fingerprint };
}

function worker(processBatch: Parameters<typeof scanOvertureRegion>[0]["processBatch"], now = Date.now)
{
  const repository = new PostgreSqlPipelineStore(
    database,
    overturePipelineName,
    (value) => value,
    (value) => value,
  );
  const progress = new PostgreSqlOvertureScanProgress(database);
  const dependencies = { progress, processBatch, repository, logger, now };
  return { repository, progress, dependencies };
}

function loopOf(
  admissions: readonly (typeof fixtureAdmission)[],
  dependencies: Parameters<typeof scanOvertureRegion>[0],
  cap = 2,
  lockPool = pool,
): OvertureLoadLoop
{
  return new OvertureLoadLoop({
    due: () =>
      Promise.resolve(
        new Map(admissions.map((admission): [string, ScheduledPipelineKey] => [
          admission.regionId,
          { regionId: admission.regionId, mode: "LIVE", inputData: admission },
        ])),
      ),
    withRegionLock: (regionId, operation) =>
      withPipelineOwnership(lockPool, regionId, overturePipelineName, operation),
    scan: (admission, signal) => scanOvertureRegion(dependencies, admission, signal),
    logger,
    now: Date.now,
    maxParallelScans: cap,
    intervalMilliseconds: 60000,
  });
}

it("gives a city its receipt in one round of the loop, with nobody stepping in", async () =>
{
  const admission = await city();
  const { repository, progress, dependencies } = worker(() => Promise.resolve(confirmed(0, null)));
  const loop = loopOf([admission], dependencies);
  await loop.round(new AbortController().signal);
  await loop.idle();
  expect(await repository.readCompletion(admission.regionId, admission.fingerprint, overtureProducerVersion))
    .not.toBeNull();
  expect(await progress.read(admission.regionId)).toBeNull();
});

it("resumes a scan stopped halfway from the kept cursor, without reading the region again", async () =>
{
  const admission = await city();
  const cursors: number[] = [];
  const stop = new AbortController();
  const processBatch = vi.fn(
    (input: OvertureBatchInput): Promise<ConfirmedOvertureBatch> =>
    {
      cursors.push(input.cursor.row);
      if (input.cursor.row === 2 && !stop.signal.aborted)
      {
        stop.abort(new Error("stopped"));
        return Promise.reject(new Error("stopped"));
      }
      return Promise.resolve(
        confirmed(1, input.cursor.row >= 3 ? null : { asset: 0, row: input.cursor.row + 1 }),
      );
    },
  );
  const { repository, progress, dependencies } = worker(processBatch);
  await expect(scanOvertureRegion(dependencies, admission, stop.signal)).rejects.toThrow("stopped");
  expect(await progress.read(admission.regionId)).toMatchObject({
    cursor: { asset: 0, row: 2 },
    counts: { scanned: 2 },
  });
  expect(await scanOvertureRegion(dependencies, admission, new AbortController().signal)).toBe("COMPLETED");
  expect(cursors).toEqual([0, 1, 2, 2, 3]);
  const receipt = await repository.readCompletion(
    admission.regionId,
    admission.fingerprint,
    overtureProducerVersion,
  );
  expect(receipt?.recordCount).toBe("4");
});

it("never scans the same region in two loads at once", async () =>
{
  const admission = await city();
  let inside = 0;
  let highest = 0;
  let calls = 0;
  const processBatch = async (): Promise<ConfirmedOvertureBatch> =>
  {
    calls += 1;
    inside += 1;
    highest = Math.max(highest, inside);
    await new Promise((resolve) => setTimeout(resolve, 300));
    inside -= 1;
    return confirmed(1, null);
  };
  const first = worker(processBatch);
  const second = worker(processBatch);
  const one = loopOf([admission], first.dependencies);
  const other = loopOf([admission], second.dependencies);
  await Promise.all([one.round(new AbortController().signal), other.round(new AbortController().signal)]);
  await Promise.all([one.idle(), other.idle()]);
  expect(highest).toBe(1);
  expect(calls).toBe(1);
});

it("keeps a failure's backoff in the table and gives up after the 12 hour window", async () =>
{
  const admission = await city();
  let clock = Date.parse("2026-11-25T00:00:00.000Z");
  const processBatch = vi.fn((): Promise<ConfirmedOvertureBatch> =>
    Promise.reject(new OvertureImportError("OVERTURE_SOURCE_UNAVAILABLE", true))
  );
  const { repository, progress, dependencies } = worker(processBatch, () => clock);
  const signal = new AbortController().signal;
  expect(await scanOvertureRegion(dependencies, admission, signal)).toBe("WAITING");
  const first = await progress.read(admission.regionId);
  expect(first).toMatchObject({ attempts: 1, givenUp: false });
  expect(Date.parse(first?.nextAttemptAt ?? "")).toBeGreaterThan(clock);
  expect(await scanOvertureRegion(dependencies, admission, signal)).toBe("WAITING");
  expect(processBatch).toHaveBeenCalledOnce();
  for (let step = 0; step < 100 && !(await progress.read(admission.regionId))?.givenUp; step += 1)
  {
    clock += 15 * 60 * 1000 + 1;
    await scanOvertureRegion(dependencies, admission, signal);
  }
  const final = await progress.read(admission.regionId);
  expect(final).toMatchObject({ givenUp: true, nextAttemptAt: null });
  expect(clock - Date.parse(final?.windowStartedAt ?? "")).toBeGreaterThanOrEqual(12 * 60 * 60 * 1000);
  const reads = processBatch.mock.calls.length;
  expect(await scanOvertureRegion(dependencies, admission, signal)).toBe("GAVE_UP");
  expect(processBatch.mock.calls.length).toBe(reads);
  expect(await repository.readCompletion(admission.regionId, admission.fingerprint, overtureProducerVersion))
    .toBeNull();
});

it("starts the cursor again when the input fingerprint changed", async () =>
{
  const admission = await city("a".repeat(64));
  const cursors: number[] = [];
  const stop = new AbortController();
  const processBatch = vi.fn<(input: OvertureBatchInput) => Promise<ConfirmedOvertureBatch>>()
    .mockImplementationOnce((input) =>
    {
      cursors.push(input.cursor.row);
      return Promise.resolve(confirmed(1, { asset: 0, row: 1 }));
    })
    .mockImplementationOnce(() =>
    {
      stop.abort(new Error("stopped"));
      return Promise.reject(new Error("stopped"));
    })
    .mockImplementation((input) =>
    {
      cursors.push(input.cursor.row);
      return Promise.resolve(confirmed(1, null));
    });
  const { progress, dependencies } = worker(processBatch);
  await expect(scanOvertureRegion(dependencies, admission, stop.signal)).rejects.toThrow("stopped");
  expect((await progress.read(admission.regionId))?.cursor).toEqual({ asset: 0, row: 1 });
  cursors.length = 0;
  const changed = { ...admission, fingerprint: "c".repeat(64) };
  expect(await scanOvertureRegion(dependencies, changed, new AbortController().signal)).toBe("COMPLETED");
  expect(cursors[0]).toBe(0);
});

it("starts no more scans than its cap, and the other load takes the cities above it, with no wait for a connection", async () =>
{
  const first = await city();
  const second = await city();
  const gate = new Promise<void>((resolve) => setTimeout(resolve, 600));
  const scanned: string[] = [];
  const processBatch = async (input: OvertureBatchInput): Promise<ConfirmedOvertureBatch> =>
  {
    scanned.push(input.admission.regionId);
    await gate;
    return confirmed(1, null);
  };
  // Each load holds one connection for the lock of the one city it scans: the pool of locks is as big as the cap.
  const pools = [1, 2].map(() =>
    new pg.Pool({ connectionString: environment.connectionUrl("providers_loader_login"), max: 1 })
  );
  try
  {
    const loops = pools.map((lockPool) =>
      loopOf([first, second], worker(processBatch).dependencies, 1, lockPool)
    );
    for (const loop of loops) await loop.round(new AbortController().signal);
    // The first load took the first city and stopped at its cap; the second found that city busy, which did not use up
    // its cap, and took the second.
    await vi.waitFor(() => expect(scanned).toHaveLength(2), { timeout: 5000 });
    expect(scanned.sort()).toEqual([first.regionId, second.regionId].sort());
    await Promise.all(loops.map((loop) => loop.idle()));
  }
  finally
  {
    await Promise.all(pools.map((lockPool) => lockPool.end()));
  }
});
