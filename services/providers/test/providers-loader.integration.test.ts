import pino from "pino";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { createProvidersLoader } from "../src/application/configurations/providers-loader.ts";
import type { ICities } from "../src/domain/repositories/cities/i-cities.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";

let database: DatabaseEnvironment;
let elasticsearch: ElasticsearchEnvironment;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  elasticsearch = await startElasticsearchEnvironment();
}, 300000);

afterAll(async () =>
{
  await database.stop();
  await elasticsearch.stop();
}, 300000);

it(
  "wires the loader against the real database and index, registers its workflows, and closes without leaving a pool open",
  async () =>
  {
    const readRegions = vi.fn<ICities["readRegions"]>();
    const cities: ICities = {
      readRegions,
      readBoundaries: vi.fn(),
      classifyPoints: vi.fn(),
      readNeighboringCities: vi.fn(),
    };
    const loader = await createProvidersLoader({
      databaseUrl: database.connectionUrl("providers_loader_login"),
      elasticsearchUrl: elasticsearch.node,
      elasticsearchIndexPrefix: elasticsearch.indexPrefix,
      logger: pino({ level: "silent" }),
      cities,
    });
    try
    {
      const workflows = Object.keys(loader.mastra.listWorkflows());
      expect(workflows).toContain("overture-publication-check");
      expect(workflows).toContain("schedule");
      await loader.providers.health();
    }
    finally
    {
      await loader.close();
    }
    expect(readRegions).not.toHaveBeenCalled();
  },
  120000,
);
