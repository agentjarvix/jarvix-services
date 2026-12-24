import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { WebProviderPromoter } from "../src/application/providers/web-provider-promotion.ts";
import type { ProviderHistoryScope } from "../src/domain/repositories/provider/i-provider-history-repository.ts";
import { PostgreSqlWebCandidates } from "../src/infrastructure/postgresql/web-candidate/postgresql-web-candidates.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { createProviderSourceFixture } from "./support/provider-source-fixture.ts";

const scope: ProviderHistoryScope = { applicationId: "app-1", tenantId: "tenant-a" };

let database: DatabaseEnvironment;
let elasticsearch: ElasticsearchEnvironment;
let runtime: pg.Pool;
let catalogWriter: pg.Pool;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  elasticsearch = await startElasticsearchEnvironment();
  runtime = new pg.Pool({ connectionString: database.connectionUrl("providers"), max: 2 });
  catalogWriter = new pg.Pool({
    connectionString: database.connectionUrl("providers_catalog_writer_login"),
    max: 2,
  });
}, 300000);

afterAll(async () =>
{
  await Promise.all([runtime.end(), catalogWriter.end()]);
  await database.stop();
  await elasticsearch.stop();
}, 300000);

it("writes a promoted Provider's keys with the catalog writer login, which holds nothing else", async () =>
{
  const { repository, writer } = createProviderSourceFixture(
    catalogWriter,
    elasticsearch.node,
    fetch,
    elasticsearch.indexPrefix,
  );
  await repository.initialize();
  const candidates = new PostgreSqlWebCandidates(runtime, 3600);
  const [id] = await candidates.keep(scope, [{
    url: "https://writer.example/contato",
    phone: "+5545999997777",
    title: "Writer Login",
    excerpt: "Encanador",
  }]);
  if (id === undefined) throw new Error("Expected an id");
  const provider = await new WebProviderPromoter(candidates, writer).promote(scope, { id });
  const keys = await catalogWriter.query("SELECT key FROM public.provider_key WHERE provider_id = $1", [
    provider.providerId,
  ]);
  expect(keys.rows.length).toBeGreaterThan(0);
});

it("cannot read or write the pipeline, Mastra's or any other table, and cannot change the schema", async () =>
{
  const refused: readonly string[] = [
    "SELECT * FROM ingestion.pipeline_state",
    "INSERT INTO ingestion.pipeline_state DEFAULT VALUES",
    "DELETE FROM ingestion.pipeline_configuration",
    "SELECT * FROM mastra.mastra_workflow_snapshot",
    "SELECT * FROM public.web_candidate",
    "SELECT * FROM public.provider_history",
    "SELECT * FROM public.google_places_quota_reservation",
    "CREATE TABLE public.not_allowed (id int)",
    "CREATE TABLE ingestion.not_allowed (id int)",
    "TRUNCATE public.provider_key",
  ];
  for (const statement of refused)
  {
    const error = await catalogWriter.query(statement).then(() => null, (failure: unknown) => failure);
    // 42501 is "permission denied": the statement was refused for want of a grant, not for a name that is wrong.
    expect(error instanceof pg.DatabaseError ? error.code : error, statement).toBe("42501");
  }
});
