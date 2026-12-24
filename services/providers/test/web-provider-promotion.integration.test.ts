import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { WebProviderPromoter, webSourceSystem } from "../src/application/providers/web-provider-promotion.ts";
import type { ProviderHistoryScope } from "../src/domain/repositories/provider/i-provider-history-repository.ts";
import { PostgreSqlWebCandidates } from "../src/infrastructure/postgresql/web-candidate/postgresql-web-candidates.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { createProviderSourceFixture } from "./support/provider-source-fixture.ts";

const mine: ProviderHistoryScope = { applicationId: "app-1", tenantId: "tenant-a" };
const other: ProviderHistoryScope = { applicationId: "app-1", tenantId: "tenant-b" };

let database: DatabaseEnvironment;
let elasticsearch: ElasticsearchEnvironment;
let pool: pg.Pool;
let owner: pg.Pool;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  elasticsearch = await startElasticsearchEnvironment();
  // The runtime role holds the candidates under row-level security; the loader login writes the catalog.
  pool = new pg.Pool({ connectionString: database.connectionUrl("providers"), max: 4 });
  owner = new pg.Pool({ connectionString: database.connectionUrl("providers_loader_login"), max: 4 });
}, 300000);

afterAll(async () =>
{
  await Promise.all([pool.end(), owner.end()]);
  await database.stop();
  await elasticsearch.stop();
}, 300000);

it("keeps a page for its tenant only and forgets it when its time has passed", async () =>
{
  const candidates = new PostgreSqlWebCandidates(pool, 3600);
  const [id] = await candidates.keep(mine, [{
    url: "https://a.example/",
    phone: "+5545999990000",
    title: "A",
    excerpt: "a",
  }]);
  if (id === undefined) throw new Error("Expected an id");
  expect(await candidates.take(mine, id)).toMatchObject({
    id,
    url: "https://a.example/",
    phone: "+5545999990000",
  });
  expect(await candidates.take(other, id)).toBeNull();
  expect(await candidates.take(mine, "not-an-id")).toBeNull();
  const short = new PostgreSqlWebCandidates(pool, 1);
  const [soon] = await short.keep(mine, [{
    url: "https://b.example/",
    phone: "+5545999990001",
    title: "B",
    excerpt: "b",
  }]);
  if (soon === undefined) throw new Error("Expected an id");
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(await short.take(mine, soon)).toBeNull();
});

it("promotes a returned page once, merges the second time, refuses an unknown id and finds the Provider by search", async () =>
{
  const { repository, writer } = createProviderSourceFixture(
    owner,
    elasticsearch.node,
    fetch,
    elasticsearch.indexPrefix,
  );
  await repository.initialize();
  const candidates = new PostgreSqlWebCandidates(pool, 3600);
  const promoter = new WebProviderPromoter(candidates, writer);
  const [id] = await candidates.keep(mine, [{
    url: "https://lima.example/contato",
    phone: "+5545999991234",
    title: "Lima Encanador",
    excerpt: "Encanador 24 horas em Foz do Iguaçu",
  }]);
  if (id === undefined) throw new Error("Expected an id");

  const first = await promoter.promote(mine, { id, category: "Encanador", city: "Foz do Iguaçu" });
  const second = await promoter.promote(mine, { id, category: "Encanador", city: "Foz do Iguaçu" });
  expect(second.providerId).toBe(first.providerId);
  expect(second.sources.filter(({ system }) => system === webSourceSystem)).toHaveLength(1);

  await expect(promoter.promote(mine, { id: "0199d000-0000-7000-8000-0000000000ff" })).rejects.toMatchObject({
    reason: "UNKNOWN_OR_EXPIRED",
  });
  await expect(promoter.promote(other, { id })).rejects.toMatchObject({ reason: "UNKNOWN_OR_EXPIRED" });

  // A later search, with no web, finds the written Provider.
  const result = await repository.search(
    { terms: ["Lima"], excludedTerms: [], excludedNames: [], preferredNames: [], coverage: "POSSIBLE" },
    { regionId: "0199d000-0000-7000-8000-000000000011", city: "Foz do Iguaçu" },
    { results: 10, bytes: 32768 },
    5000,
  );
  expect(result.hits.map((hit) => hit.provider.providerId)).toContain(first.providerId);
});
