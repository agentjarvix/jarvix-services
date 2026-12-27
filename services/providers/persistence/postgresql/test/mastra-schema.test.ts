import { PostgresStoreVNext } from "@mastra/pg";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  type EmptyDatabase,
  startDatabaseEnvironment,
  startEmptyDatabase,
} from "../support/database-environment.ts";
import { readMastraCatalog, type TableCatalog } from "../support/schema-catalog.ts";

/** The tables the loads use: the runs of a workflow, who executes each, the schedules, and the stored definitions. */
const ownedTables = [
  "mastra_schedule_triggers",
  "mastra_schedules",
  "mastra_workflow_definitions",
  "mastra_workflow_run_entries",
  "mastra_workflow_run_owners",
  "mastra_workflow_runs",
  "mastra_workflow_snapshot",
];

let environment: DatabaseEnvironment;
let empty: EmptyDatabase;
let ours: TableCatalog;
let theirs: TableCatalog;

beforeAll(async () =>
{
  [environment, empty] = await Promise.all([startDatabaseEnvironment(), startEmptyDatabase()]);
  const mastra = new PostgresStoreVNext({
    id: "reference",
    schemaName: "services_providers",
    connectionString: empty.url,
    observability: { connectionString: empty.url, schemaName: "services_providers" },
  });
  await mastra.init().finally(() => mastra.close());
  const [own, reference] = [environment.connectionUrl("providers_owner"), empty.url].map((connectionString) =>
    new pg.Client({ connectionString })
  );
  if (own === undefined || reference === undefined) throw new Error("A database is missing");
  await Promise.all([own.connect(), reference.connect()]);
  [ours, theirs] = [await readMastraCatalog(own), await readMastraCatalog(reference)];
  await Promise.all([own.end(), reference.end()]);
});

afterAll(async () =>
{
  await Promise.all([environment.stop(), empty.stop()]);
});

describe("Mastra's tables", () =>
{
  it("are the ones the loads use, and nothing else", () =>
  {
    expect([...ours.keys()].sort()).toEqual(ownedTables);
  });

  it.each(ownedTables)("%s is what the pinned Mastra creates", (table) =>
  {
    expect(ours.get(table)).toEqual(theirs.get(table));
  });
});
