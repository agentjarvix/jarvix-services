import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerIndex } from "../src/infrastructure/elasticsearch/provider/provider-index.ts";
import { copyProviders } from "../src/infrastructure/provider-copy/copy-providers.ts";
import { ElasticsearchProviderCatalogSource } from "../src/infrastructure/provider-copy/provider-catalog-source.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { createProviderSourceFixture, sourceRequest } from "./support/provider-source-fixture.ts";

const StoredDocumentSchema = z.object({ _source: z.record(z.string(), z.unknown()) });

let database: DatabaseEnvironment;
let elasticsearch: ElasticsearchEnvironment;
let pool: pg.Pool;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  elasticsearch = await startElasticsearchEnvironment();
  pool = new pg.Pool({ connectionString: database.connectionUrl("providers_loader_login"), max: 4 });
}, 300000);

afterAll(async () =>
{
  await pool.end();
  await database.stop();
  await elasticsearch.stop();
}, 300000);

interface ProviderKeyRow
{
  readonly key: string;
  readonly provider_id: string;
}

async function keys(): Promise<readonly string[]>
{
  const result = await pool.query<ProviderKeyRow>(
    "SELECT key, provider_id FROM public.provider_key ORDER BY key",
  );
  return result.rows.map((row) => `${row.key}=${row.provider_id}`);
}

it("copies the previous catalog with its ids, drops the community fields, writes the keys and runs again safely", async () =>
{
  const previousPrefix = `${elasticsearch.indexPrefix}old-`;
  // The previous catalog: written through the writer, then given the community fields it used to store.
  const previous = createProviderSourceFixture(pool, elasticsearch.node, fetch, previousPrefix);
  await previous.repository.initialize();
  const results = await previous.writer.write([
    sourceRequest("kept-cnpj", "RECEITA_FEDERAL", "00AB1234000155"),
    sourceRequest("kept-gers", "OVERTURE", "gers-kept"),
    sourceRequest("deleted-gers", "OVERTURE", "gers-deleted"),
  ]);
  const [keptProvider, , deletedResult] = results;
  if (keptProvider === undefined || !("provider" in keptProvider))
  {
    throw new Error("Expected a written Provider");
  }
  if (deletedResult === undefined || !("provider" in deletedResult))
  {
    throw new Error("Expected a written Provider");
  }
  await previous.writer.delete(deletedResult.provider.providerId);
  const alias = providerIndex(previousPrefix).alias;
  const stored = StoredDocumentSchema.parse(
    await (await fetch(new URL(`${alias}/_doc/${keptProvider.provider.providerId}`, elasticsearch.node)))
      .json(),
  );
  await fetch(new URL(`${alias}/_doc/${keptProvider.provider.providerId}?refresh=true`, elasticsearch.node), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...stored._source, communityBalance: 3, communityRecommendations: [] }),
  });
  await pool.query("DELETE FROM public.provider_key");

  const target = new ElasticsearchProviderRepository(
    elasticsearch.node,
    undefined,
    undefined,
    undefined,
    elasticsearch.indexPrefix,
  );
  await target.initialize();
  const source = new ElasticsearchProviderCatalogSource(
    elasticsearch.node,
    undefined,
    undefined,
    previousPrefix,
  );
  expect(await copyProviders(source, target, pool)).toEqual({
    providers: 3,
    written: 3,
    deleted: 1,
    inserted: 4,
    existing: 0,
    conflicts: 0,
  });
  expect((await target.read(keptProvider.provider.providerId))?.providerId).toBe(
    keptProvider.provider.providerId,
  );
  expect((await target.read(deletedResult.provider.providerId))?.deletedAt).toBeDefined();
  const copied = await keys();
  expect(copied).toHaveLength(4);
  // A second run changes nothing.
  expect(await copyProviders(source, target, pool)).toEqual({
    providers: 3,
    written: 0,
    deleted: 1,
    inserted: 0,
    existing: 4,
    conflicts: 0,
  });
  expect(await keys()).toEqual(copied);
});
