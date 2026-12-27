import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerDocument } from "../src/infrastructure/elasticsearch/provider/provider-document.ts";
import { providerIndex } from "../src/infrastructure/elasticsearch/provider/provider-index.ts";
import { copyProviders } from "../src/infrastructure/provider-copy/copy-providers.ts";
import { ElasticsearchProviderCatalogSource } from "../src/infrastructure/provider-copy/provider-catalog-source.ts";
import { reconcileProviders } from "../src/infrastructure/provider-copy/reconcile-providers.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { createProviderSourceFixture, sourceRequest } from "./support/provider-source-fixture.ts";
import { uuidV7 } from "./support/uuid-v7.ts";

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

/** Gives a Provider of the previous catalog the community recommendations of one source record. */
async function giveRecommendations(
  prefix: string,
  provider: Provider,
  forCount: number,
  againstCount: number,
): Promise<void>
{
  const origin = provider.sources[0];
  if (origin === undefined) throw new Error("Expected a source");
  const recommended = Provider.parse({
    ...provider.toJSON(),
    communityRecommendations: [{
      origin: { system: origin.system, recordId: origin.recordId },
      forCount,
      againstCount,
      firstAt: "2026-01-01T00:00:00Z",
      lastAt: "2026-11-01T00:00:00Z",
    }],
  });
  const response = await fetch(
    new URL(`${providerIndex(prefix).alias}/_doc/${provider.providerId}?refresh=true`, elasticsearch.node),
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(providerDocument(recommended)),
    },
  );
  expect(response.ok).toBe(true);
}

/** The balance the index stores for a Provider, which the ranking reads. */
async function storedBalance(prefix: string, providerId: string): Promise<unknown>
{
  const stored = StoredDocumentSchema.parse(
    await (await fetch(new URL(`${providerIndex(prefix).alias}/_doc/${providerId}`, elasticsearch.node)))
      .json(),
  );
  return stored._source["communityBalance"];
}

async function keys(): Promise<readonly string[]>
{
  const result = await pool.query<ProviderKeyRow>(
    "SELECT key, provider_id FROM provider_key ORDER BY key",
  );
  return result.rows.map((row) => `${row.key}=${row.provider_id}`);
}

it("copies the previous catalog with its ids and community recommendations, writes the keys and runs again safely", async () =>
{
  const previousPrefix = `${elasticsearch.indexPrefix}old-`;
  // The previous catalog: written through the writer, then given the community recommendations it stores.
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
  await giveRecommendations(previousPrefix, keptProvider.provider, 4, 1);
  await pool.query("DELETE FROM provider_key");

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
  expect((await target.read(keptProvider.provider.providerId))?.communityRecommendations).toEqual(
    (await previous.repository.read(keptProvider.provider.providerId))?.communityRecommendations,
  );
  expect(await storedBalance(elasticsearch.indexPrefix, keptProvider.provider.providerId)).toBe(3);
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

it("keeps a shared key with the oldest Provider, counts the other as a conflict and runs again without change", async () =>
{
  const previousPrefix = `${elasticsearch.indexPrefix}shared-`;
  const previous = createProviderSourceFixture(pool, elasticsearch.node, fetch, previousPrefix);
  await previous.repository.initialize();
  const [written] = await previous.writer.write([sourceRequest("shared-gers", "OVERTURE", "gers-shared")]);
  if (written === undefined || !("provider" in written)) throw new Error("Expected a written Provider");
  const alias = providerIndex(previousPrefix).alias;
  const stored = StoredDocumentSchema.parse(
    await (await fetch(new URL(`${alias}/_doc/${written.provider.providerId}`, elasticsearch.node))).json(),
  );
  // A newer document of the previous catalog that holds the same keys under another id.
  const newer = uuidV7();
  await fetch(new URL(`${alias}/_doc/${newer}?refresh=true`, elasticsearch.node), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...stored._source, providerId: newer }),
  });
  await pool.query("DELETE FROM provider_key");
  const target = new ElasticsearchProviderRepository(
    elasticsearch.node,
    undefined,
    undefined,
    undefined,
    `${elasticsearch.indexPrefix}shared-target-`,
  );
  await target.initialize();
  const source = new ElasticsearchProviderCatalogSource(
    elasticsearch.node,
    undefined,
    undefined,
    previousPrefix,
  );
  const first = await copyProviders(source, target, pool);
  expect(first.conflicts).toBeGreaterThan(0);
  const held = await keys();
  expect(held.length).toBeGreaterThan(0);
  // UUIDv7 order is creation order: the older id holds every key.
  expect(held.every((entry) => entry.endsWith(`=${written.provider.providerId}`))).toBe(true);
  expect(await copyProviders(source, target, pool)).toMatchObject({ inserted: 0, written: 0 });
  expect(await keys()).toEqual(held);
});

it("reconciles only the community recommendations into a catalog that changed since the copy, and reads them back", async () =>
{
  const previousPrefix = `${elasticsearch.indexPrefix}recon-`;
  const previous = createProviderSourceFixture(pool, elasticsearch.node, fetch, previousPrefix);
  await previous.repository.initialize();
  const [first, second] = await previous.writer.write([
    sourceRequest("recon-first", "OVERTURE", "gers-recon-first"),
    sourceRequest("recon-second", "OVERTURE", "gers-recon-second"),
  ]);
  if (first === undefined || !("provider" in first) || second === undefined || !("provider" in second))
  {
    throw new Error("Expected written Providers");
  }
  const target = new ElasticsearchProviderRepository(
    elasticsearch.node,
    undefined,
    undefined,
    undefined,
    `${elasticsearch.indexPrefix}recon-target-`,
  );
  await target.initialize();
  const source = new ElasticsearchProviderCatalogSource(
    elasticsearch.node,
    undefined,
    undefined,
    previousPrefix,
  );
  await copyProviders(source, target, pool);
  // After the switch this catalog changes the first Provider, while the previous one is given the recommendations
  // of both and a third Provider that only it holds.
  const held = await target.readForWrite([first.provider.providerId]);
  const current = held.get(first.provider.providerId)?.provider;
  if (current === undefined) throw new Error("Expected a copied Provider");
  const changed = Provider.parse({
    ...current.toJSON(),
    updatedAt: "2031-01-01T00:00:00Z",
    names: [...(current.names ?? []), {
      value: "Written after the switch",
      kind: "TRADE",
      origin: { system: current.sources[0]?.system, recordId: current.sources[0]?.recordId },
    }],
  });
  await target.writeGroup([changed], held);
  await giveRecommendations(previousPrefix, first.provider, 5, 2);
  await giveRecommendations(previousPrefix, second.provider, 0, 3);
  const [late] = await previous.writer.write([sourceRequest("recon-late", "OVERTURE", "gers-recon-late")]);
  if (late === undefined || !("provider" in late)) throw new Error("Expected a written Provider");
  await giveRecommendations(previousPrefix, late.provider, 1, 0);

  expect(await reconcileProviders(source, target)).toEqual({
    recommended: 3,
    updated: 2,
    unchanged: 0,
    missing: 1,
    conflicts: 0,
    mismatches: 0,
  });
  const after = await target.read(first.provider.providerId);
  expect(after?.names).toEqual(changed.names);
  expect(after?.updatedAt).toBe(changed.updatedAt);
  expect(after?.communityRecommendations?.map((fact) => [fact.forCount, fact.againstCount])).toEqual([[
    5,
    2,
  ]]);
  expect(await storedBalance(`${elasticsearch.indexPrefix}recon-target-`, first.provider.providerId)).toBe(3);
  expect(await storedBalance(`${elasticsearch.indexPrefix}recon-target-`, second.provider.providerId)).toBe(
    -3,
  );
  expect(await target.read(late.provider.providerId)).toBeNull();
  // A second run finds everything in place and writes nothing.
  expect(await reconcileProviders(source, target)).toEqual({
    recommended: 3,
    updated: 0,
    unchanged: 2,
    missing: 1,
    conflicts: 0,
    mismatches: 0,
  });
});
