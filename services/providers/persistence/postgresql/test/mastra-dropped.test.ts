import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

interface TableRow
{
  readonly name: string;
}

let environment: DatabaseEnvironment;
let client: pg.Client;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  client = new pg.Client({ connectionString: environment.connectionUrl("providers_owner") });
  await client.connect();
}, 300000);

afterAll(async () =>
{
  await client.end();
  await environment.stop();
}, 300000);

it("leaves no Mastra table in the service's schema once the migrations have run, and keeps the catalog's own", async () =>
{
  const tables = await client.query<TableRow>(
    `SELECT relname AS name FROM pg_class
     WHERE relnamespace = 'services_providers'::regnamespace AND relkind IN ('r', 'p') AND NOT relispartition`,
  );
  const names = tables.rows.map((row) => row.name);
  expect(names.filter((name) => name.startsWith("mastra_"))).toEqual([]);
  expect(names).toContain("pipeline_completion");
  expect(names).toContain("overture_scan_progress");
});
