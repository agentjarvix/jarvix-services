import { createAccessVerifier } from "@agentjarvix/sdk/access";
import pg from "pg";
import pino from "pino";
import { ElasticsearchProviderRepository } from "../../infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { GooglePlacesClient } from "../../infrastructure/google-places/google-places-client.ts";
import { CitiesMcpClient } from "../../infrastructure/mcp/cities-mcp-client.ts";
import { createClientCredentialsToken } from "../../infrastructure/mcp/client-credentials-token.ts";
import { providersMcpHttpServer } from "../../infrastructure/mcp/providers-mcp-server.ts";
import { PostgreSqlProviderHistory } from "../../infrastructure/postgresql/history/postgresql-provider-history.ts";
import { PostgreSqlNeighborsOffers } from "../../infrastructure/postgresql/neighbors-offers/postgresql-neighbors-offers.ts";
import { PostgreSqlCityLoadRequests } from "../../infrastructure/postgresql/postgresql-city-load-requests.ts";
import {
  PostgreSqlGooglePlacesQuota,
  PostgreSqlTavilyQuota,
} from "../../infrastructure/postgresql/quota/postgresql-search-quota.ts";
import { copyProviders, type ProviderCopyResult } from "../../infrastructure/provider-copy/copy-providers.ts";
import { assertCopyTargetDiffersFromSource } from "../../infrastructure/provider-copy/copy-target-guard.ts";
import { ElasticsearchProviderCatalogSource } from "../../infrastructure/provider-copy/provider-catalog-source.ts";
import {
  type ProviderReconcileResult,
  reconcileProviders,
} from "../../infrastructure/provider-copy/reconcile-providers.ts";
import { ProviderWriter } from "../../infrastructure/provider-write/provider-writer.ts";
import { TavilySearch } from "../../infrastructure/tavily/tavily-search.ts";
import { WebSearch } from "../../infrastructure/web-search/web-search.ts";
import { ChannelVerificationRecorder } from "../providers/channel-verification.ts";
import { GooglePlacesProviderSearch } from "../providers/google-places-provider-search.ts";
import { ProviderSearch } from "../providers/provider-search.ts";
import { ProviderTools } from "../providers/provider-tools.ts";
import { WebProviderDiscovery } from "../providers/web-provider-discovery.ts";
import { createProvidersLoader } from "./providers-loader.ts";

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

function positiveInteger(name: string, fallback?: number): number
{
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} is not a positive integer`);
  return value;
}

function optionalVariable(name: string): string | undefined
{
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** The one way this process asks cities-of-world: as its own application and tenant, with an access it renews. */
function citiesClient(): CitiesMcpClient
{
  return new CitiesMcpClient(new URL(requiredVariable("PROVIDERS_CITIES_MCP_URL")), {
    applicationId: requiredVariable("PROVIDERS_CITIES_APPLICATION_ID"),
    tenantId: requiredVariable("PROVIDERS_CITIES_TENANT_ID"),
    accessToken: createClientCredentialsToken({
      tokenUrl: new URL(requiredVariable("PROVIDERS_ACCESS_TOKEN_URL")),
      clientId: requiredVariable("PROVIDERS_ACCESS_CLIENT_ID"),
      clientSecret: requiredVariable("PROVIDERS_ACCESS_CLIENT_SECRET"),
      timeoutMs: positiveInteger("PROVIDERS_ACCESS_TOKEN_TIMEOUT_MS", 10_000),
    }),
  });
}

function listenPort(): number
{
  const port = Number(optionalVariable("PROVIDERS_PORT") ?? "3002");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PROVIDERS_PORT is not a port");
  return port;
}

/** A monthly cap of a paid source; 1000 as Jarvix has it unless the deployment says otherwise. */
function monthlyCap(name: string): number
{
  const cap = positiveInteger(name, 1000);
  if (cap > 1000) throw new Error(`${name} is above 1000`);
  return cap;
}

/**
 * Serves the provider tools over MCP, as a process of its own. It reads the catalog, the history and the quotas with
 * the runtime login; the Providers it discovers or promotes are written with the catalog writer's login, which holds
 * only the Provider keys. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "providers", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = new pg.Pool({ connectionString: requiredVariable("PROVIDERS_DATABASE_URL") });
  const writerPool = new pg.Pool({
    connectionString: requiredVariable("PROVIDERS_LOADER_DATABASE_URL"),
    max: 2,
  });
  const providers = new ElasticsearchProviderRepository(
    requiredVariable("PROVIDERS_ELASTICSEARCH_URL"),
    optionalVariable("PROVIDERS_ELASTICSEARCH_USERNAME"),
    optionalVariable("PROVIDERS_ELASTICSEARCH_PASSWORD"),
    undefined,
    optionalVariable("PROVIDERS_ELASTICSEARCH_INDEX_PREFIX"),
  );
  const cities = citiesClient();
  const writer = new ProviderWriter(writerPool, providers);
  const history = new PostgreSqlProviderHistory(pool);
  const search = new ProviderSearch({
    providers,
    cities,
    history,
    live: {
      places: new GooglePlacesProviderSearch(
        new GooglePlacesClient(requiredVariable("PROVIDERS_GOOGLE_PLACES_API_KEY")),
        new PostgreSqlGooglePlacesQuota(pool),
        cities,
        monthlyCap("PROVIDERS_GOOGLE_PLACES_MONTHLY_CAP"),
      ),
      writer,
    },
    web: new WebProviderDiscovery(
      new WebSearch(
        new PostgreSqlTavilyQuota(pool),
        new TavilySearch(requiredVariable("PROVIDERS_TAVILY_API_KEY")),
        monthlyCap("PROVIDERS_TAVILY_MONTHLY_CAP"),
      ),
    ),
    cityLoads: new PostgreSqlCityLoadRequests(pool),
    logger: {
      info: (message, fields) => logger.info(fields, message),
      warn: (message, fields) => logger.warn(fields, message),
    },
  });
  const tools = new ProviderTools(
    search,
    history,
    new ChannelVerificationRecorder(providers, writer),
    new PostgreSqlNeighborsOffers(pool),
    {
      searchLimits: {
        results: positiveInteger("PROVIDERS_SEARCH_RESULTS"),
        bytes: positiveInteger("PROVIDERS_SEARCH_BYTES"),
      },
      searchTimeoutMs: positiveInteger("PROVIDERS_SEARCH_TIMEOUT_MS"),
    },
    providers,
  );
  const applicationClaim = optionalVariable("PROVIDERS_ACCESS_APPLICATION_CLAIM");
  const door = providersMcpHttpServer({
    tools,
    log: (size) => logger.info(size, "tool result"),
    verifyAccess: createAccessVerifier({
      issuer: requiredVariable("PROVIDERS_ACCESS_ISSUER"),
      audience: requiredVariable("PROVIDERS_ACCESS_AUDIENCE"),
      jwksUri: requiredVariable("PROVIDERS_ACCESS_JWKS_URI"),
      ...(applicationClaim === undefined ? {} : { applicationClaim }),
    }),
    trustedApplications: new Set(
      requiredVariable("PROVIDERS_TRUSTED_APPLICATIONS").split(",").map((application) => application.trim())
        .filter((
          application,
        ) => application !== ""),
    ),
  });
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
    await Promise.all([cities.close(), pool.end(), writerPool.end()]);
  }
}

/**
 * Copies the provider catalog of a Jarvix that is still running into this service: every Provider with its id and
 * facts, and the provider_key rows of the live ones. The source is only read. It never runs against production
 * without its owner's approval, and it can run again to bring the copy up to date.
 *
 * It refuses to start when the source and the target are the same cluster with the same index prefix.
 *
 * For the owner's approval of a production run: it rewrites the whole catalog into an index on the same slow disk as
 * the live one. When it is scheduled, state the provider count, run it off-peak, and if write latency rises the
 * remedy is a pause between pages.
 */
export async function runCopyProviders(): Promise<ProviderCopyResult>
{
  const sourceUrl = requiredVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_URL");
  const targetUrl = requiredVariable("PROVIDERS_ELASTICSEARCH_URL");
  const sourcePrefix = optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_INDEX_PREFIX");
  const targetPrefix = optionalVariable("PROVIDERS_ELASTICSEARCH_INDEX_PREFIX");
  assertCopyTargetDiffersFromSource(
    { url: sourceUrl, ...(sourcePrefix === undefined ? {} : { indexPrefix: sourcePrefix }) },
    { url: targetUrl, ...(targetPrefix === undefined ? {} : { indexPrefix: targetPrefix }) },
  );
  const logger = pino({ name: "providers-copy", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = new pg.Pool({ connectionString: requiredVariable("PROVIDERS_LOADER_DATABASE_URL"), max: 2 });
  const target = new ElasticsearchProviderRepository(
    targetUrl,
    optionalVariable("PROVIDERS_ELASTICSEARCH_USERNAME"),
    optionalVariable("PROVIDERS_ELASTICSEARCH_PASSWORD"),
    undefined,
    optionalVariable("PROVIDERS_ELASTICSEARCH_INDEX_PREFIX"),
  );
  const source = new ElasticsearchProviderCatalogSource(
    sourceUrl,
    optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_USERNAME"),
    optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_PASSWORD"),
    sourcePrefix,
  );
  try
  {
    await target.initialize();
    const schema = (await pool.query<SchemaRow>("SELECT current_schema() AS schema"))
      .rows[0]?.schema;
    if (schema === undefined || schema === null || schema === "public")
    {
      throw new Error(
        "The copy target must be the service login, whose search_path names the service schema",
      );
    }
    const result = await copyProviders(source, target, pool);
    logger.info({ event: "providers_copy_completed", ...result });
    return result;
  }
  finally
  {
    await pool.end();
  }
}

/**
 * Brings the community recommendations of a Jarvix that is still running into this service's catalog, to the
 * Providers it holds, and changes nothing else in their documents. The source is only read. It never runs against
 * production without its owner's approval; it can run again, and it ends by reading the recommended Providers back and
 * counting those that differ from the source.
 *
 * It refuses to start when the source and the target are the same cluster with the same index prefix.
 */
export async function runReconcileProviders(): Promise<ProviderReconcileResult>
{
  const sourceUrl = requiredVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_URL");
  const targetUrl = requiredVariable("PROVIDERS_ELASTICSEARCH_URL");
  const sourcePrefix = optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_INDEX_PREFIX");
  const targetPrefix = optionalVariable("PROVIDERS_ELASTICSEARCH_INDEX_PREFIX");
  assertCopyTargetDiffersFromSource(
    { url: sourceUrl, ...(sourcePrefix === undefined ? {} : { indexPrefix: sourcePrefix }) },
    { url: targetUrl, ...(targetPrefix === undefined ? {} : { indexPrefix: targetPrefix }) },
  );
  const logger = pino({ name: "providers-reconcile", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const target = new ElasticsearchProviderRepository(
    targetUrl,
    optionalVariable("PROVIDERS_ELASTICSEARCH_USERNAME"),
    optionalVariable("PROVIDERS_ELASTICSEARCH_PASSWORD"),
    undefined,
    targetPrefix,
  );
  const source = new ElasticsearchProviderCatalogSource(
    sourceUrl,
    optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_USERNAME"),
    optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_PASSWORD"),
    sourcePrefix,
  );
  await target.initialize();
  const result = await reconcileProviders(source, target);
  logger.info({ event: "providers_reconcile_completed", ...result });
  return result;
}

/**
 * Loads the provider catalog from Overture every day, as a process of its own: it holds a login that writes the
 * catalog and Mastra's runs, while the process that answers requests holds only a reader. It asks cities-of-world
 * over the network, as the application and tenant it is configured with, and runs until it is stopped.
 */
export async function runLoad(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "providers-loader", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const cities = citiesClient();
  const indexPrefix = optionalVariable("PROVIDERS_ELASTICSEARCH_INDEX_PREFIX");
  const username = optionalVariable("PROVIDERS_ELASTICSEARCH_USERNAME");
  const password = optionalVariable("PROVIDERS_ELASTICSEARCH_PASSWORD");
  const loader = await createProvidersLoader({
    databaseUrl: requiredVariable("PROVIDERS_LOADER_DATABASE_URL"),
    elasticsearchUrl: requiredVariable("PROVIDERS_ELASTICSEARCH_URL"),
    ...(indexPrefix === undefined ? {} : { elasticsearchIndexPrefix: indexPrefix }),
    ...(username === undefined ? {} : { elasticsearchUsername: username }),
    ...(password === undefined ? {} : { elasticsearchPassword: password }),
    logger,
    cities,
  });
  try
  {
    await loader.mastra.startWorkers();
    await new Promise<void>((resolve) =>
    {
      if (shutdown.aborted) resolve();
      shutdown.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  finally
  {
    await loader.close();
    await cities.close();
  }
}
