import { withPostgreSqlOwnership } from "@agentjarvix/sdk/ownership";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import pino from "pino";
import { createCitiesDoor } from "../../infrastructure/mcp/cities-door.ts";
import {
  type CitiesMcpDependencies,
  createApplicationCitiesMcpServer,
  createModelCitiesMcpServer,
} from "../../infrastructure/mcp/cities-mcp-server.ts";
import { loadOvertureDivisions } from "../../infrastructure/overture/load-overture-divisions.ts";
import { OvertureDivisionsSource } from "../../infrastructure/overture/overture-divisions-source.ts";
import { captureOvertureIbgeBridge } from "../../infrastructure/overture/overture-ibge-bridge.ts";
import { PostgreSqlCityBatches } from "../../infrastructure/postgresql/catalog/postgresql-city-batches.ts";
import { PostgreSqlRegions } from "../../infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { startErrorReports } from "../../infrastructure/sentry/error-reports.ts";
import { loadLatestDivisions } from "../overture/load-latest-divisions.ts";

/** Where Overture lists the releases of its data. */
const overtureCatalogUrl = "https://stac.overturemaps.org/catalog.json";
/** What the one running load is called to the lock that keeps two from running. */
const overtureDivisionsLoadId = "overture-divisions";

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
  startErrorReports("cities-of-world-serve");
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

/**
 * Loads Overture's Divisions once, as a process of its own, and ends: a daily CronJob starts it. It holds a login that
 * writes the regions, while the process that answers lookups holds only a reader. Only one load runs at a time, across
 * every process, and a load that finds another one running does nothing. A failed load ends with an error, so that the
 * job shows it failed, and the next day's load starts again from the latest release.
 */
export async function runLoad(shutdown: AbortSignal): Promise<void>
{
  startErrorReports("cities-of-world-load");
  const logger = pino({ name: "cities-of-world", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const connectionString = requiredVariable("CITIES_LOADER_DATABASE_URL");
  const pool = new pg.Pool({ connectionString });
  const ownershipPool = new pg.Pool({ connectionString });
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  const regions = new PostgreSqlRegions(database);
  const source = new OvertureDivisionsSource();
  try
  {
    const owned = await withPostgreSqlOwnership(
      ownershipPool,
      ["cities-of-world", overtureDivisionsLoadId],
      async (ownershipSignal) =>
      {
        const signal = AbortSignal.any([ownershipSignal, shutdown]);
        return loadLatestDivisions({
          releases: (releasesSignal) => source.releases(overtureCatalogUrl, releasesSignal),
          publishedRelease: () => regions.readOvertureRelease(),
          captureBridge: (bridgeSignal) =>
            captureOvertureIbgeBridge(
              bridgeSignal,
              fetch,
              (bridgeSource, dropped, total) =>
                logger.warn({ source: bridgeSource, dropped, total }, "municipality bridge rows dropped"),
            ),
          publish: (input, publishSignal) =>
            loadOvertureDivisions(regions, source, input.release, input.bridge, publishSignal),
        }, signal);
      },
    );
    if (owned.status === "busy")
    {
      logger.info("another load is running");
      return;
    }
    const ran = owned.value;
    if (ran.status === "CURRENT")
    {
      logger.info({ release: ran.release }, "the catalog holds the latest release");
    }
    else
    {
      logger.info(
        { release: ran.release, loaded: ran.result.loaded, conflicts: ran.result.conflicts.length },
        "release loaded",
      );
    }
  }
  finally
  {
    await Promise.all([ownershipPool.end(), database.destroy()]);
  }
}
