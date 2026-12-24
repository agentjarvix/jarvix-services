import pg from "pg";
import pino from "pino";
import { ElasticsearchProviderRepository } from "../../infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { copyProviders, type ProviderCopyResult } from "../../infrastructure/provider-copy/copy-providers.ts";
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
 */
export async function runCopyProviders(): Promise<ProviderCopyResult>
{
  const logger = pino({ name: "providers-copy", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = new pg.Pool({ connectionString: requiredVariable("PROVIDERS_LOADER_DATABASE_URL"), max: 2 });
  const target = new ElasticsearchProviderRepository(
    requiredVariable("PROVIDERS_ELASTICSEARCH_URL"),
    optionalVariable("PROVIDERS_ELASTICSEARCH_USERNAME"),
    optionalVariable("PROVIDERS_ELASTICSEARCH_PASSWORD"),
    undefined,
    optionalVariable("PROVIDERS_ELASTICSEARCH_INDEX_PREFIX"),
  );
  const source = new ElasticsearchProviderCatalogSource(
    requiredVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_URL"),
    optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_USERNAME"),
    optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_PASSWORD"),
    optionalVariable("PROVIDERS_COPY_SOURCE_ELASTICSEARCH_INDEX_PREFIX"),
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
