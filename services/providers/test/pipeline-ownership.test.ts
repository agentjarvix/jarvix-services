import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { withPipelineOwnership } from "../src/infrastructure/postgresql/pipeline-ownership.ts";

const firstRegionId = "0199c19a-0000-7000-8000-000000000001";

const secondRegionId = "0199c19a-0000-7000-8000-000000000002";

let postgres: DatabaseEnvironment | undefined;

let first: pg.Pool;

let second: pg.Pool;

interface BackendRow
{
  readonly pid: number;
}

beforeAll(async () =>
{
  postgres = await startDatabaseEnvironment();
  const connectionString = postgres.connectionUrl("providers_loader_login");
  first = new pg.Pool({ connectionString, max: 2, application_name: "pipeline-ownership-first" });
  second = new pg.Pool({ connectionString, max: 2, application_name: "pipeline-ownership-second" });
  await first.query("SELECT 1");
}, 120000);

afterAll(async () =>
{
  await first.end();
  await second.end();
  await postgres?.stop();
});

describe("regional pipeline execution ownership", () =>
{
  it("excludes another execution of the same pipeline and region without waiting or invoking it", async () =>
  {
    const result = await withPipelineOwnership(first, firstRegionId, "overture-import", async () =>
    {
      let invoked = false;
      const competitor = await withPipelineOwnership(second, firstRegionId, "overture-import", () =>
      {
        invoked = true;
        return Promise.resolve("unexpected");
      });
      expect(competitor).toEqual({ status: "busy" });
      expect(invoked).toBe(false);
      return "original";
    });
    expect(result).toEqual({ status: "executed", value: "original" });
    expect(
      await withPipelineOwnership(second, firstRegionId, "overture-import", () => Promise.resolve("next")),
    )
      .toEqual({ status: "executed", value: "next" });
  });

  it("allows different regions and different pipelines to execute independently", async () =>
  {
    await withPipelineOwnership(first, firstRegionId, "overture-import", async () =>
    {
      expect(await withPipelineOwnership(second, secondRegionId, "overture-import", () => Promise.resolve(1)))
        .toEqual({ status: "executed", value: 1 });
      expect(await withPipelineOwnership(second, firstRegionId, "overture", () => Promise.resolve(2)))
        .toEqual({ status: "executed", value: 2 });
    });
  });

  it("uses the same scope for both accepted UUID letter cases", async () =>
  {
    await withPipelineOwnership(first, firstRegionId, "overture-import", async () =>
    {
      expect(
        await withPipelineOwnership(
          second,
          firstRegionId.toUpperCase(),
          "overture-import",
          () => Promise.resolve(1),
        ),
      )
        .toEqual({ status: "busy" });
    });
  });

  it("releases ownership after application failure and preserves the failure", async () =>
  {
    const failure = new Error("The source archive is corrupt");
    await expect(
      withPipelineOwnership(first, firstRegionId, "overture-import", () => Promise.reject(failure)),
    )
      .rejects.toBe(failure);
    expect(
      await withPipelineOwnership(
        second,
        firstRegionId,
        "overture-import",
        () => Promise.resolve("recovered"),
      ),
    )
      .toEqual({ status: "executed", value: "recovered" });
  });

  it("aborts on session loss and rejects a result produced after ownership was lost", async () =>
  {
    await expect(withPipelineOwnership(first, firstRegionId, "overture-import", async (signal) =>
    {
      const backends = await second.query<BackendRow>(
        "SELECT pid FROM pg_stat_activity WHERE application_name = 'pipeline-ownership-first' AND backend_type = 'client backend'",
      );
      expect(backends.rows).toHaveLength(1);
      const backend = backends.rows[0];
      if (backend === undefined) throw new Error("Missing ownership backend");
      const aborted = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      );
      await second.query("SELECT pg_terminate_backend($1)", [backend.pid]);
      await aborted;
      expect(signal.aborted).toBe(true);
      expect(() => signal.throwIfAborted()).toThrow();
      return "must not be accepted";
    })).rejects.toThrow();
    expect(
      await withPipelineOwnership(
        second,
        firstRegionId,
        "overture-import",
        () => Promise.resolve("replacement"),
      ),
    )
      .toEqual({ status: "executed", value: "replacement" });
  });

  it("validates the canonical scope before acquiring a connection", async () =>
  {
    await expect(withPipelineOwnership(first, "invalid", "overture-import", () => Promise.resolve(1))).rejects
      .toThrow();
    await expect(withPipelineOwnership(first, firstRegionId, " ", () => Promise.resolve(1))).rejects
      .toThrow();
    expect(first.totalCount).toBe(0);
  });
});
