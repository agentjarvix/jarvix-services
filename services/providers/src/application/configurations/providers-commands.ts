import { createAccessVerifier } from "@agentjarvix/sdk/access";
import pg from "pg";
import { ElasticsearchProviderRepository } from "../../infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { GooglePlacesClient } from "../../infrastructure/google-places/google-places-client.ts";
import { CitiesMcpClient } from "../../infrastructure/mcp/cities-mcp-client.ts";
import { createClientCredentialsToken } from "../../infrastructure/mcp/client-credentials-token.ts";
import { providersMcpHttpServer } from "../../infrastructure/mcp/providers-mcp-server.ts";
import { WebBrowserPageDrawer } from "../../infrastructure/mcp/web-browser-page-drawer.ts";
import { PostgreSqlProviderHistory } from "../../infrastructure/postgresql/history/postgresql-provider-history.ts";
import { PostgreSqlNeighborsOffers } from "../../infrastructure/postgresql/neighbors-offers/postgresql-neighbors-offers.ts";
import { PostgreSqlCityLoadRequests } from "../../infrastructure/postgresql/postgresql-city-load-requests.ts";
import { PostgreSqlLiveSearchShare } from "../../infrastructure/postgresql/quota/postgresql-live-search-share.ts";
import {
  PostgreSqlGooglePlacesQuota,
  PostgreSqlTavilyQuota,
} from "../../infrastructure/postgresql/quota/postgresql-search-quota.ts";
import { ProviderWriter } from "../../infrastructure/provider-write/provider-writer.ts";
import { reportError, startErrorReports } from "../../infrastructure/sentry/error-reports.ts";
import { TavilySearch } from "../../infrastructure/tavily/tavily-search.ts";
import { WebSearch } from "../../infrastructure/web-search/web-search.ts";
import { ChannelVerificationRecorder } from "../providers/channel-verification.ts";
import { GooglePlacesProviderSearch } from "../providers/google-places-provider-search.ts";
import { ProviderSearch } from "../providers/provider-search.ts";
import { ProviderTools } from "../providers/provider-tools.ts";
import { WebProviderDiscovery } from "../providers/web-provider-discovery.ts";
import { createProvidersLoader } from "./providers-loader.ts";
import { providersLogger } from "./providers-logger.ts";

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

/** The access with which this process enters another service, as its own client. */
function ownAccess(audience?: string): () => Promise<string>
{
  return createClientCredentialsToken({
    tokenUrl: new URL(requiredVariable("PROVIDERS_ACCESS_TOKEN_URL")),
    clientId: requiredVariable("PROVIDERS_ACCESS_CLIENT_ID"),
    clientSecret: requiredVariable("PROVIDERS_ACCESS_CLIENT_SECRET"),
    ...(audience === undefined ? {} : { audience }),
    timeoutMs: positiveInteger("PROVIDERS_ACCESS_TOKEN_TIMEOUT_MS", 10_000),
  });
}

/** The one way this process asks cities-of-world: as its own platform, customer and agent, with an access it renews. */
function citiesClient(): CitiesMcpClient
{
  return new CitiesMcpClient(new URL(requiredVariable("PROVIDERS_CITIES_MCP_URL")), {
    platformId: requiredVariable("PROVIDERS_CITIES_PLATFORM_ID"),
    tenantId: requiredVariable("PROVIDERS_CITIES_TENANT_ID"),
    agentId: requiredVariable("PROVIDERS_CITIES_AGENT_ID"),
    accessToken: ownAccess(),
  });
}

/**
 * The Web Browser, which draws a page that comes almost empty the simple way; null when the deployment gives no address,
 * and then every page is only read the simple way.
 */
function pageDrawer(): WebBrowserPageDrawer | null
{
  const url = optionalVariable("PROVIDERS_BROWSER_URL");
  if (url === undefined) return null;
  return new WebBrowserPageDrawer(new URL(url), ownAccess(requiredVariable("PROVIDERS_BROWSER_AUDIENCE")));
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

function count(name: string, fallback: number): number
{
  const text = process.env[name]?.trim();
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} is not a count`);
  return value;
}

/** How the month's live searches are shared. The total is the web source's monthly cap: its account is what is shared. */
function liveSearchShare(pool: pg.Pool): PostgreSqlLiveSearchShare
{
  const reservedPlatformIds = (optionalVariable("PROVIDERS_LIVE_SEARCH_RESERVED_FOR_PLATFORMS") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  return new PostgreSqlLiveSearchShare(pool, {
    monthlyTotal: monthlyCap("PROVIDERS_TAVILY_MONTHLY_CAP"),
    reserve: count("PROVIDERS_LIVE_SEARCH_RESERVE", 0),
    perCustomer: positiveInteger("PROVIDERS_LIVE_SEARCH_PER_CUSTOMER", 100),
    reservedPlatformIds,
  });
}

/**
 * Serves the provider tools over MCP, as a process of its own. It reads the catalog, the history and the quotas with
 * the runtime login; the Providers it discovers or promotes are written with the catalog writer's login, which holds
 * only the Provider keys. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  startErrorReports("providers-serve");
  const logger = providersLogger({ name: "providers", level: optionalVariable("LOG_LEVEL") ?? "info" });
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
  const drawer = pageDrawer();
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
    liveShare: liveSearchShare(pool),
    web: new WebProviderDiscovery(
      new WebSearch(
        new PostgreSqlTavilyQuota(pool),
        new TavilySearch(requiredVariable("PROVIDERS_TAVILY_API_KEY")),
        monthlyCap("PROVIDERS_TAVILY_MONTHLY_CAP"),
        drawer === null ? null : { drawer, log: (fields) => logger.info(fields, "page drawn") },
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
  const platformClaim = optionalVariable("PROVIDERS_ACCESS_PLATFORM_CLAIM");
  const door = providersMcpHttpServer({
    tools,
    log: (size) => logger.info(size, "tool result"),
    verifyAccess: createAccessVerifier({
      issuer: requiredVariable("PROVIDERS_ACCESS_ISSUER"),
      audience: requiredVariable("PROVIDERS_ACCESS_AUDIENCE"),
      jwksUri: requiredVariable("PROVIDERS_ACCESS_JWKS_URI"),
      ...(platformClaim === undefined ? {} : { platformClaim }),
    }),
    trustedPlatforms: new Set(
      requiredVariable("PROVIDERS_TRUSTED_PLATFORMS").split(",").map((platform) => platform.trim())
        .filter((
          platform,
        ) => platform !== ""),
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
    await Promise.all([cities.close(), drawer?.close(), pool.end(), writerPool.end()]);
  }
}

/**
 * Loads the provider catalog from Overture, as a process of its own: every minute it looks for the cities that have no
 * receipt for their present input and scans each one, where it stopped, under that city's lock, so that any number of
 * these processes can run. It holds a login that writes the catalog, while the process that answers requests holds only
 * a reader. It asks cities-of-world over the network, as the platform and agent it is configured with, and runs
 * until it is stopped.
 */
export async function runLoad(shutdown: AbortSignal): Promise<void>
{
  startErrorReports("providers-load");
  // The load goes on after an error that it logs, so the log is where each one is seen.
  const logger = providersLogger({
    name: "providers-loader",
    level: optionalVariable("LOG_LEVEL") ?? "info",
    report: reportError,
  });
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
    await loader.loop.run(AbortSignal.any([shutdown, loader.shutdown]));
  }
  finally
  {
    await loader.close();
    await cities.close();
  }
}
