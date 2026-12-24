import { CamelCasePlugin, Kysely, PostgresDialect, sql } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, it } from "vitest";
import { startDatabaseEnvironment } from "../persistence/postgresql/support/database-environment.ts";
import { overturePipelineName } from "../src/application/configurations/overture-configuration.ts";
import {
  PipelineCompletion,
  type PipelineCompletionValues,
} from "../src/application/pipelines/pipeline-completion-contract.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlPipelineStore } from "../src/infrastructure/postgresql/pipeline-store.ts";

function connect(connectionString: string): Kysely<DB>
{
  return new Kysely<DB>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString }) }),
    plugins: [new CamelCasePlugin()],
  });
}

it("reads Overture city receipts and rejects a conflicting aggregate on replay", async () =>
{
  const environment = await startDatabaseEnvironment();
  const owner = connect(environment.connectionUrl("providers_owner"));
  const database = connect(environment.connectionUrl("providers_loader_login"));
  try
  {
    const repository = new PostgreSqlPipelineStore(
      database,
      overturePipelineName,
      (value) => value,
      (value) => value,
    );
    // The regions are cities-of-world's: only their ids reach this database.
    for (let index = 0; index < 2; index += 1)
    {
      const city = { id: randomUUID() };
      await owner.insertInto("ingestion.pipelineConfiguration").values({
        regionId: city.id,
        pipelineName: overturePipelineName,
        parameters: {},
      }).execute();

      const values = {
        regionId: city.id,
        pipelineName: overturePipelineName,
        inputFingerprint: "frozen-city-input",
        producerVersion: 4,
        completedAt: "2026-11-27T06:00:00Z",
        recordCount: "100",
        overtureSummary: {
          release: "2026-11-18.0",
          refusalCounts: [
            { reason: "NO_USABLE_PHONE", count: 12 },
            { reason: "PHONE_IDENTITY_CONFLICT", count: 7 },
          ],
        },
      } satisfies PipelineCompletionValues;
      const receipt = await repository.recordCompletion(new PipelineCompletion(values));
      expect(receipt.sourceRefusals).toEqual([]);
      expect(receipt.overtureSummary).toEqual(values.overtureSummary);
      expect(await repository.readCompletion(city.id, values.inputFingerprint, 4)).toEqual(receipt);
      expect(await repository.recordCompletion(new PipelineCompletion(values))).toEqual(receipt);
      const timed = {
        ...values,
        overtureSummary: {
          ...values.overtureSummary,
          startedAt: "2026-11-27T05:00:00Z",
          durationMs: 3600000,
        },
      };
      expect(await repository.recordCompletion(new PipelineCompletion(timed)))
        .toEqual(receipt);
      await expect(repository.recordCompletion(
        new PipelineCompletion({
          ...values,
          overtureSummary: {
            ...values.overtureSummary,
            refusalCounts: [{ reason: "NO_USABLE_PHONE", count: 11 }],
          },
        }),
      )).rejects.toThrow("completion proof differs");

      await sql`INSERT INTO ingestion.pipeline_completion (region_id, pipeline_name, input_fingerprint, producer_version)
        VALUES (${city.id}::uuid, ${overturePipelineName}, 'older-completion', 3)`.execute(owner);
      const older = await repository.readCompletion(city.id, "older-completion", 3);
      expect(older?.sourceRefusals).toEqual([]);
      expect(older?.overtureSummary).toBeUndefined();
    }
  }
  finally
  {
    await Promise.all([owner.destroy(), database.destroy()]);
    await environment.stop();
  }
}, 120_000);

it("reads every configuration and every state of one mode in one query each", async () =>
{
  const environment = await startDatabaseEnvironment();
  const owner = connect(environment.connectionUrl("providers_owner"));
  const database = connect(environment.connectionUrl("providers_loader_login"));
  try
  {
    const repository = new PostgreSqlPipelineStore(
      database,
      overturePipelineName,
      (value) => value,
      (value) => value,
    );
    const cities: string[] = [];
    for (let index = 0; index < 2; index += 1)
    {
      const city = { id: randomUUID() };
      cities.push(city.id);
      await owner.insertInto("ingestion.pipelineConfiguration").values({
        regionId: city.id,
        pipelineName: overturePipelineName,
        parameters: {},
      }).execute();
      await owner.insertInto("ingestion.pipelineState").values({
        regionId: city.id,
        pipelineName: overturePipelineName,
        mode: "LIVE",
        state: "ENABLED",
        settings: {},
      }).execute();
    }
    expect((await repository.readConfigurations()).map((entry) => entry.regionId).sort()).toEqual(
      [...cities].sort(),
    );
    const live = await repository.readStates("LIVE");
    expect(live.map((entry) => entry.regionId).sort()).toEqual([...cities].sort());
    expect(live.every((entry) => entry.state === "ENABLED")).toBe(true);
  }
  finally
  {
    await Promise.all([owner.destroy(), database.destroy()]);
    await environment.stop();
  }
}, 120_000);
