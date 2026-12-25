import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { googlePlacesProviderWriteRequest } from "../src/application/providers/google-places-provider-search.ts";
import { webProviderWriteRequest } from "../src/application/providers/web-provider-write.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { createProviderSourceFixture } from "./support/provider-source-fixture.ts";

let database: DatabaseEnvironment;
let elasticsearch: ElasticsearchEnvironment;
let catalogWriter: pg.Pool;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  elasticsearch = await startElasticsearchEnvironment();
  catalogWriter = new pg.Pool({
    connectionString: database.connectionUrl("providers_catalog_writer_login"),
    max: 2,
  });
}, 300000);

afterAll(async () =>
{
  await catalogWriter.end();
  await database.stop();
  await elasticsearch.stop();
}, 300000);

it(
  "adds a web page to the Provider that already has its telephone, and makes a new Provider for a new one",
  async () =>
  {
    const { repository, writer } = createProviderSourceFixture(
      catalogWriter,
      elasticsearch.node,
      fetch,
      elasticsearch.indexPrefix,
    );
    await repository.initialize();
    const phone = "+5545999995555";
    const [known] = await writer.write([
      googlePlacesProviderWriteRequest(
        "op-known",
        {
          place: {
            id: "place-known",
            displayName: { text: "Lima Encanador" },
            internationalPhoneNumber: phone,
          },
          phone,
          location: "WITHIN_CITY",
        },
        "2026-12-24T10:00:00.000Z",
      ),
    ]);
    if (known === undefined || !("provider" in known)) throw new Error("Expected the known Provider");
    const page = {
      url: "https://lima.example/contato",
      phone,
      title: "Lima Encanador Foz",
      city: "Foz do Iguaçu",
      description: "Encanador 24 horas",
      observedAt: "2026-12-24T11:00:00.000Z",
    };
    const [merged] = await writer.write([webProviderWriteRequest(page)]);
    if (merged === undefined || !("provider" in merged)) throw new Error("Expected the merged Provider");
    expect(merged.provider.providerId).toBe(known.provider.providerId);
    expect(merged.provider.links?.map(({ url }) => url)).toContain(page.url);
    const [other] = await writer.write([
      webProviderWriteRequest({ ...page, url: "https://other.example/", phone: "+5545999996666" }),
    ]);
    if (other === undefined || !("provider" in other)) throw new Error("Expected a new Provider");
    expect(other.provider.providerId).not.toBe(known.provider.providerId);
  },
  300000,
);
