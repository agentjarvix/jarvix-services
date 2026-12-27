import { Mastra } from "@mastra/core/mastra";
import { PostgresStoreVNext } from "@mastra/pg";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import pino from "pino";
import { createOvertureDivisionsScheduleWorkflow } from "../../infrastructure/mastra/overture-divisions-schedule-workflow.ts";
import { createCitiesDoor } from "../../infrastructure/mcp/cities-door.ts";
import {
  type CitiesMcpDependencies,
  createApplicationCitiesMcpServer,
  createModelCitiesMcpServer,
} from "../../infrastructure/mcp/cities-mcp-server.ts";
import { loadOvertureDivisions } from "../../infrastructure/overture/load-overture-divisions.ts";
import { OvertureDivisionsSource } from "../../infrastructure/overture/overture-divisions-source.ts";
import { captureOvertureIbgeBridge } from "../../infrastructure/overture/overture-ibge-bridge.ts";
import { copyRegions, type RegionCopyResult } from "../../infrastructure/postgresql/catalog/copy-regions.ts";
import { PostgreSqlCityBatches } from "../../infrastructure/postgresql/catalog/postgresql-city-batches.ts";
import { PostgreSqlRegions } from "../../infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { createOvertureDivisionsWorkflow } from "../overture/overture-divisions-workflow.ts";

interface SchemaRow
{
  readonly schema: string | null;
}

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

function optionalVariable(name: string): string | undefined
{
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function listenPort(): number
{
  const port = Number(optionalVariable("CITIES_PORT") ?? "3001");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("CITIES_PORT is not a port");
  return port;
}

/**
 * Serves the lookups over MCP, as a process of its own: it holds only a reader of the catalog, while the loader holds
 * the login that writes. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "cities-of-world", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = new pg.Pool({ connectionString: requiredVariable("CITIES_DATABASE_URL") });
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  const applicationClaim = optionalVariable("CITIES_ACCESS_APPLICATION_CLAIM");
  const tools: CitiesMcpDependencies = {
    batches: new PostgreSqlCityBatches(database),
    regions: new PostgreSqlRegions(database),
    log: (size) => logger.info(size, "tool result"),
  };
  const door = createCitiesDoor(
    {
      access: {
        issuer: requiredVariable("CITIES_ACCESS_ISSUER"),
        audience: requiredVariable("CITIES_ACCESS_AUDIENCE"),
        jwksUri: requiredVariable("CITIES_ACCESS_JWKS_URI"),
        ...(applicationClaim === undefined ? {} : { applicationClaim }),
      },
      trustedApplications: new Set(
        requiredVariable("CITIES_TRUSTED_APPLICATIONS").split(",").map((application) => application.trim())
          .filter((
            application,
          ) => application !== ""),
      ),
    },
    {
      servers: {
        "/mcp": () => createModelCitiesMcpServer(tools),
        "/mcp/application": () => createApplicationCitiesMcpServer(tools),
      },
      log: (entry) => logger.info(entry, "call"),
    },
  );
  try
  {
    await new Promise<void>((resolve, reject) =>
    {
      door.once("error", reject);
      door.listen(listenPort(), () => resolve());
    });
    await new Promise<void>((resolve) =>
    {
      if (shutdown.aborted) resolve();
      shutdown.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  finally
  {
    await new Promise<void>((resolve) =>
    {
      door.close(() => resolve());
      door.closeAllConnections();
    });
    await database.destroy();
  }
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
  // The login's search_path names the service schema, and Mastra keeps its tables there beside the service's own.
  const databaseSchema = (await pool.query<SchemaRow>("SELECT current_schema() AS schema")).rows[0]?.schema;
  if (databaseSchema === undefined || databaseSchema === null)
  {
    throw new Error("The loader login has no schema");
  }
  const storage = new PostgresStoreVNext({
    id: "cities-of-world",
    schemaName: databaseSchema,
    disableInit: true,
    connectionString,
    observability: { connectionString, schemaName: databaseSchema },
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
