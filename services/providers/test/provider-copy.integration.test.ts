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
import { ElasticsearchProviderCatalogSource } from "../src/infrastructure/provider-copy/provider-catalog-source.ts";
import { reconcileProviders } from "../src/infrastructure/provider-copy/reconcile-providers.ts";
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
  // The target starts as the previous catalog was when the switch happened.
  await target.writeGroup(
    [first.provider, second.provider],
    await target.readForWrite([first.provider.providerId, second.provider.providerId]),
  );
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
