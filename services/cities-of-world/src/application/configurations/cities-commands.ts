import { Mastra } from "@mastra/core/mastra";
import { PostgresStoreVNext } from "@mastra/pg";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { createOvertureDivisionsScheduleWorkflow } from "../../infrastructure/mastra/overture-divisions-schedule-workflow.ts";
import { loadOvertureDivisions } from "../../infrastructure/overture/load-overture-divisions.ts";
import { OvertureDivisionsSource } from "../../infrastructure/overture/overture-divisions-source.ts";
import { captureOvertureIbgeBridge } from "../../infrastructure/overture/overture-ibge-bridge.ts";
import { copyRegions, type RegionCopyResult } from "../../infrastructure/postgresql/catalog/copy-regions.ts";
import { PostgreSqlRegions } from "../../infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { createOvertureDivisionsWorkflow } from "../overture/overture-divisions-workflow.ts";

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

/** Copies the regions from a previous catalog into this service's database. */
export async function runCopyRegions(): Promise<RegionCopyResult>
{
  const source = new pg.Pool({ connectionString: requiredVariable("CITIES_COPY_SOURCE_DATABASE_URL") });
  const target = new pg.Pool({ connectionString: requiredVariable("CITIES_DATABASE_URL") });
  try
  {
    return await copyRegions(source, target);
  }
  finally
  {
    await Promise.all([source.end(), target.end()]);
  }
}

/**
 * Loads Overture's Divisions every day, as a process of its own: it holds a login that writes the regions and
 * Mastra's runs, while the process that answers lookups holds only a reader. It runs until it is stopped.
 */
export async function runLoad(shutdown: AbortSignal): Promise<void>
{
  const connectionString = requiredVariable("CITIES_LOADER_DATABASE_URL");
  const pool = new pg.Pool({ connectionString });
  const ownershipPool = new pg.Pool({ connectionString });
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  const storage = new PostgresStoreVNext({
    id: "cities-of-world",
    schemaName: "mastra",
    disableInit: true,
    connectionString,
    observability: { connectionString, schemaName: "mastra" },
  });
  const regions = new PostgreSqlRegions(database);
  const source = new OvertureDivisionsSource();
  const workflow = createOvertureDivisionsWorkflow({
    captureBridge: (signal) => captureOvertureIbgeBridge(signal),
    publish: (input, signal) => loadOvertureDivisions(regions, source, input.release, input.bridge, signal),
  });
  const schedule = createOvertureDivisionsScheduleWorkflow(
    workflow,
    regions,
    source,
    ownershipPool,
    () => !shutdown.aborted,
    shutdown,
  );
  const mastra = new Mastra({
    storage,
    workflows: { [workflow.id]: workflow, [schedule.id]: schedule },
    recovery: { workflows: "off" },
    notifications: { dispatch: { enabled: false } },
  });
  try
  {
    await mastra.startWorkers();
    await new Promise<void>((resolve) =>
    {
      if (shutdown.aborted) resolve();
      shutdown.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  finally
  {
    await mastra.shutdown();
    await Promise.all([ownershipPool.end(), database.destroy()]);
  }
}
