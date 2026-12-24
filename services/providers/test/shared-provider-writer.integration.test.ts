import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerIndex } from "../src/infrastructure/elasticsearch/provider/provider-index.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { createProviderSourceFixture, sourceRequest } from "./support/provider-source-fixture.ts";

let database: DatabaseEnvironment | undefined;
let search: ElasticsearchEnvironment | undefined;
let node: string;
let indexPrefix: string;
let data: pg.Pool | undefined;

beforeAll(async () =>
{
  [database, search] = await Promise.all([
    startDatabaseEnvironment(),
    startElasticsearchEnvironment(),
  ]);
  node = search.node;
  indexPrefix = search.indexPrefix;
  data = new pg.Pool({ connectionString: database.connectionUrl("providers_loader_login"), max: 2 });
});

afterAll(async () =>
{
  await data?.end();
  await database?.stop();
  await search?.stop();
});

it.each([false, true])(
  "shares Provider identity across two writer instances (%s)",
  async (reverse) =>
  {
    if (data === undefined) throw new Error("Provider fixture is unavailable");
    const first = createProviderSourceFixture(data, node, fetch, indexPrefix);
    const second = createProviderSourceFixture(data, node, fetch, indexPrefix);
    const repository = new ElasticsearchProviderRepository(node, undefined, undefined, fetch, indexPrefix);
    const run = randomUUID();
    try
    {
      await repository.initialize();
      const requests = [
        sourceRequest(`cnpj-${run}`, "RECEITA_FEDERAL", "00AB1234000155", true),
        sourceRequest(`overture-${run}`, "OVERTURE", `overture-${run}`, true),
      ];
      if (reverse) requests.reverse();
      const initial = requests[0];
      const incoming = requests[1];
      if (initial === undefined || incoming === undefined)
      {
        throw new Error("Both source requests are required");
      }
      const [created] = await first.writer.write([initial]);
      // The same source written again through another writer merges into the same Provider and changes nothing.
      expect(await second.writer.write([initial])).toEqual([created]);
      const [joined] = await second.writer.write([incoming]);
      if (
        created === undefined || !("provider" in created) || joined === undefined || !("provider" in joined)
      )
      {
        throw new Error("Both sources must be written");
      }
      expect(joined.provider.providerId).toBe(created.provider.providerId);
      expect(joined.provider.sources).toHaveLength(2);
    }
    finally
    {
      await fetch(new URL(providerIndex(indexPrefix).name, node), { method: "DELETE" });
      await data.query("DELETE FROM public.provider_key");
    }
  },
);
