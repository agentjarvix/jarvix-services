import { Mastra } from "@mastra/core/mastra";
import { PostgresStoreVNext } from "@mastra/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import type { IOvertureSource } from "../src/application/overture/overture-source-contract.ts";
import {
  createOverturePublicationCheck,
  readScheduledOverturePublication,
} from "../src/infrastructure/mastra/overture-publication-check.ts";

let database: DatabaseEnvironment;
let ownershipPool: pg.Pool;
const instances: Mastra[] = [];

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  ownershipPool = new pg.Pool({ connectionString: database.connectionUrl("providers_loader_login"), max: 2 });
}, 300000);

afterAll(async () =>
{
  await Promise.all(instances.map((mastra) => mastra.shutdown()));
  await ownershipPool.end();
  await database.stop();
}, 300000);

const publication = {
  release: "2026-09-23.0",
  previousRelease: null,
  assets: [{ url: "https://example.invalid/places", size: 1, etag: "asset", bbox: null }],
  changelog: [],
  taxonomy: {
    version: "2026-09-23.0",
    contentHash: "taxonomy",
    entries: [{ code: "fixture", label: "Fixture", hierarchy: ["fixture"] }],
  },
};

it(
  "shares one Overture publication check across ticks and a restarted instance, and checks again in the next interval",
  async () =>
  {
    const releases = vi.fn<IOvertureSource["releases"]>().mockResolvedValue([publication.release]);
    const publicationOf = vi.fn<IOvertureSource["publication"]>().mockResolvedValue(publication);
    const source = { releases, publication: publicationOf };
    const build = () =>
    {
      const workflow = createOverturePublicationCheck(source);
      const storage = new PostgresStoreVNext({
        id: "providers",
        schemaName: "services_providers",
        disableInit: true,
        connectionString: database.connectionUrl("providers_loader_login"),
        observability: {
          connectionString: database.connectionUrl("providers_loader_login"),
          schemaName: "services_providers",
        },
      });
      const mastra = new Mastra({
        storage,
        workflows: { [workflow.id]: workflow },
        recovery: { workflows: "off" },
        notifications: { dispatch: { enabled: false } },
      });
      instances.push(mastra);
      // A workflow is itself thenable, so it travels in an object.
      return { workflow };
    };
    const { workflow: first } = build();
    const now = new Date("2026-11-25T00:00:00Z");
    const read = (workflow: typeof first, date: Date) =>
      readScheduledOverturePublication(
        workflow,
        ownershipPool,
        "https://example.invalid/catalog",
        604800,
        date,
        new AbortController().signal,
      );
    expect(await read(first, now)).toEqual(publication);
    const { workflow: restarted } = build();
    expect(await read(restarted, new Date(now.getTime() + 1000))).toEqual(publication);
    expect(releases).toHaveBeenCalledTimes(1);
    expect(publicationOf).toHaveBeenCalledTimes(1);
    expect(await read(restarted, new Date(now.getTime() + 604800000))).toEqual(publication);
    expect(releases).toHaveBeenCalledTimes(2);
  },
  120000,
);
