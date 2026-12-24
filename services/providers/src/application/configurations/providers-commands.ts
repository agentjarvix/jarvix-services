import pg from "pg";
import pino from "pino";
import { ElasticsearchProviderRepository } from "../../infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { copyProviders, type ProviderCopyResult } from "../../infrastructure/provider-copy/copy-providers.ts";
import { assertCopyTargetDiffersFromSource } from "../../infrastructure/provider-copy/copy-target-guard.ts";
import { ElasticsearchProviderCatalogSource } from "../../infrastructure/provider-copy/provider-catalog-source.ts";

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
