import pg from "pg";
import pino from "pino";
import { ElasticsearchProviderRepository } from "../../infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { CitiesMcpClient } from "../../infrastructure/mcp/cities-mcp-client.ts";
import { createClientCredentialsToken } from "../../infrastructure/mcp/client-credentials-token.ts";
import { copyProviders, type ProviderCopyResult } from "../../infrastructure/provider-copy/copy-providers.ts";
import { assertCopyTargetDiffersFromSource } from "../../infrastructure/provider-copy/copy-target-guard.ts";
import { ElasticsearchProviderCatalogSource } from "../../infrastructure/provider-copy/provider-catalog-source.ts";
import { createProvidersLoader } from "./providers-loader.ts";

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

function positiveInteger(name: string, fallback: number): number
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
 * Loads the provider catalog from Overture every day, as a process of its own: it holds a login that writes the
 * catalog and Mastra's runs, while the process that answers requests holds only a reader. It asks cities-of-world
 * over the network, as the application and tenant it is configured with, and runs until it is stopped.
 */
export async function runLoad(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "providers-loader", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const cities = new CitiesMcpClient(new URL(requiredVariable("PROVIDERS_CITIES_MCP_URL")), {
    applicationId: requiredVariable("PROVIDERS_CITIES_APPLICATION_ID"),
    tenantId: requiredVariable("PROVIDERS_CITIES_TENANT_ID"),
    accessToken: createClientCredentialsToken({
      tokenUrl: new URL(requiredVariable("PROVIDERS_ACCESS_TOKEN_URL")),
      clientId: requiredVariable("PROVIDERS_ACCESS_CLIENT_ID"),
      clientSecret: requiredVariable("PROVIDERS_ACCESS_CLIENT_SECRET"),
      timeoutMs: positiveInteger("PROVIDERS_ACCESS_TOKEN_TIMEOUT_MS", 10_000),
    }),
  });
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
