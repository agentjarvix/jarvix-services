import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PostgreSqlProviderHistory } from "../../../src/infrastructure/postgresql/history/postgresql-provider-history.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

function fileOf(path: string): string
{
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
}

interface TableRow
{
  readonly name: string;
}

interface CountRow
{
  readonly n: number;
}

interface LookRow
{
  readonly functions_to_restore: string;
  readonly policies_to_drop: string;
  readonly migrations_to_forget: string;
}

interface Customer
{
  readonly platformId: string;
  readonly tenantId: string;
}

/** Every table that keeps something of a customer. */
const customerTables = ["live_search_use", "neighbors_offer", "provider_history", "provider_preference"];
const look = fileOf("way-back/V18/0-look.sql");
const back = fileOf("way-back/V18/1-function.sql");
const forward = fileOf("migrations/V18__erase_live_search_use.sql").replaceAll(
  "${flyway:defaultSchema}",
  "services_providers",
);

let environment: DatabaseEnvironment;
let owner: pg.Pool;
let runtime: pg.Pool;
let history: PostgreSqlProviderHistory;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new pg.Pool({ connectionString: environment.connectionUrl("providers_owner"), max: 1 });
  runtime = new pg.Pool({ connectionString: environment.connectionUrl("providers"), max: 1 });
  history = new PostgreSqlProviderHistory(runtime);
}, 300000);

afterAll(async () =>
{
  await runtime.end();
  await owner.end();
  await environment.stop();
}, 300000);

/** One row of the customer in each table, and two months of its live searches. */
async function seed({ platformId, tenantId }: Customer): Promise<void>
{
  const ids = [platformId, tenantId];
  await owner.query(
    `INSERT INTO provider_history (platform_id, tenant_id, agent_id, case_reference, provider_id, person_id)
      VALUES ($1, $2, 'agent-1', 'case-1', uuidv7(), 'ana')`,
    ids,
  );
  await owner.query(
    `INSERT INTO provider_preference (platform_id, tenant_id, agent_id, owner_id, owner_kind, provider_id, preference)
      VALUES ($1, $2, 'agent-1', 'ana', 'PERSON', uuidv7(), 'PREFER')`,
    ids,
  );
  await owner.query(
    `INSERT INTO neighbors_offer (platform_id, tenant_id, agent_id, work_reference) VALUES ($1, $2, 'agent-1', 'work-1')`,
    ids,
  );
  await owner.query(
    `INSERT INTO live_search_use (month_start, platform_id, tenant_id, reservations)
      VALUES ('2026-12-01', $1, $2, 2), ('2027-01-01', $1, $2, 3)`,
    ids,
  );
}

/** How many rows each table keeps of the customer, in the order of the tables. */
async function keptOf({ platformId, tenantId }: Customer): Promise<readonly number[]>
{
  const counts: number[] = [];
  for (const table of customerTables)
  {
    const { rows } = await owner.query<CountRow>(
      `SELECT count(*)::int AS n FROM ${table} WHERE platform_id = $1 AND tenant_id = $2`,
      [platformId, tenantId],
    );
    counts.push(rows[0]?.n ?? 0);
  }
  return counts;
}

async function looked(): Promise<LookRow | undefined>
{
  return (await owner.query<LookRow>(look)).rows[0];
}

const everything = [2, 1, 1, 1];
const nothing = [0, 0, 0, 0];

it("erases a customer from every table that keeps it, and leaves the month's total and every other customer", async () =>
{
  // A table added later with a customer's rows has to be erased too.
  const { rows: tables } = await owner.query<TableRow>(
    `SELECT table_name AS name FROM information_schema.columns
      WHERE table_schema = 'services_providers' AND column_name = 'tenant_id' ORDER BY 1`,
  );
  expect(tables.map((table) => table.name)).toEqual(customerTables);

  const gone = { platformId: "shop", tenantId: "customer-gone" };
  const kept = [{ ...gone, tenantId: "customer-kept" }, { ...gone, platformId: "other-shop" }];
  for (const customer of [gone, ...kept])
  {
    await seed(customer);
    expect(await keptOf(customer)).toEqual(everything);
  }
  await owner.query(
    "INSERT INTO tavily_quota (month_start, reservations, shared_reservations) VALUES ('2027-01-01', 9, 9)",
  );

  // A call that names no customer, or no platform, reaches nothing.
  await history.eraseTenant({ ...gone, tenantId: "" });
  await history.eraseTenant({ ...gone, platformId: "" });
  expect(await keptOf(gone)).toEqual(everything);

  for (let time = 0; time < 2; time++)
  {
    await history.eraseTenant(gone);
    expect(await keptOf(gone)).toEqual(nothing);
    for (const customer of kept) expect(await keptOf(customer)).toEqual(everything);
  }
  const { rows: month } = await owner.query<CountRow>("SELECT shared_reservations AS n FROM tavily_quota");
  expect(month).toEqual([{ n: 9 }]);
  // The runtime still sees no count without naming whose it is: the new policy is the owner's alone.
  const { rows: seen } = await runtime.query<CountRow>("SELECT count(*)::int AS n FROM live_search_use");
  expect(seen).toEqual([{ n: 0 }]);
});

it("goes back from V18 to the erasure that leaves the count, refuses while a later version is in the history, and comes forward again", async () =>
{
  const customer = { platformId: "back", tenantId: "customer-back" };
  await seed(customer);
  const done = { functions_to_restore: "0", policies_to_drop: "0", migrations_to_forget: "0" };
  expect(await looked()).toEqual({
    functions_to_restore: "1",
    policies_to_drop: "1",
    migrations_to_forget: "1",
  });
  await owner.query(
    `INSERT INTO services_providers.flyway_schema_history (installed_rank, version, description, type, script, checksum,
      installed_by, execution_time, success) SELECT max(installed_rank) + 1, '19', 'later', 'SQL', 'V19__later.sql', 0,
      'test', 0, true FROM services_providers.flyway_schema_history`,
  );
  await expect(owner.query(back)).rejects.toThrow(/A migration came after V18/u);
  await owner.query("ROLLBACK");
  await owner.query("DELETE FROM services_providers.flyway_schema_history WHERE version = '19'");
  for (let time = 0; time < 2; time++)
  {
    await owner.query(back);
    expect(await looked()).toEqual(done);
  }
  await history.eraseTenant(customer);
  // The migration written again, as Flyway would run it: only then does the owner see the count, and erase it.
  await owner.query(forward);
  expect(await keptOf(customer)).toEqual([2, 0, 0, 0]);
  await history.eraseTenant(customer);
  expect(await keptOf(customer)).toEqual(nothing);
  const { rows: grants } = await owner.query<TableRow>(
    `SELECT grantee AS name FROM information_schema.routine_privileges
      WHERE routine_schema = 'services_providers' AND routine_name = 'provider_erase_tenant'
        AND grantee <> 'providers_owner'`,
  );
  expect(grants).toEqual([{ name: "providers_runtime" }]);
});
