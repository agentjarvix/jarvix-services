import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

function sqlOf(path: string): string
{
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8").replaceAll(
    "${flyway:defaultSchema}",
    "services_finances",
  );
}

/** The migrations of the model's change, in the order Flyway runs them. */
const across = ["migrations/V2__agent_and_platform.sql"].map(sqlOf);

/** Every table that says whose a row is, and one row of each, written as the version before wrote it. */
const tables = ["cashbook", "finance_account", "finance_transaction", "finance_receipt"] as const;
const seed = [
  "INSERT INTO cashbook (id, owner_kind, name, currency) VALUES ('11111111-1111-7111-8111-111111111111', 'TENANT', 'Home', 'BRL')",
  `INSERT INTO finance_account (id, cashbook_id, name, kind) VALUES
    ('22222222-2222-7222-8222-222222222222', '11111111-1111-7111-8111-111111111111', 'Wallet', 'MONEY'),
    ('33333333-3333-7333-8333-333333333333', '11111111-1111-7111-8111-111111111111', 'Food', 'EXPENSE')`,
  `INSERT INTO finance_transaction (id, cashbook_id, transaction_date, amount_cents, from_account_id, to_account_id, status, origin)
    VALUES ('44444444-4444-7444-8444-444444444444', '11111111-1111-7111-8111-111111111111', '2026-01-02', 1500,
      '22222222-2222-7222-8222-222222222222', '33333333-3333-7333-8333-333333333333', 'RECORDED', 'PERSON')`,
  `INSERT INTO finance_receipt (id, transaction_id, file_name, content_type, storage_key, size_bytes)
    VALUES ('55555555-5555-7555-8555-555555555555', '44444444-4444-7444-8444-444444444444', 'r.pdf', 'application/pdf', 'k/1', 100)`,
];

interface RelationRow
{
  readonly relname: string;
}

interface CountRow
{
  readonly n: number;
}

interface WhatRow
{
  readonly what: string;
}

interface ConstraintRow
{
  readonly conname: string;
}

interface PolicyRow
{
  readonly policyname: string;
}

/** The scripts that go back from the change. */
function backOf(name: string): string
{
  return readFileSync(fileURLToPath(new URL(`../way-back/V2/${name}`, import.meta.url)), "utf8");
}
const look = backOf("0-look.sql");
const back = backOf("1-names.sql");

interface LookRow
{
  readonly [count: string]: string | number;
}

interface FormRow
{
  readonly form: string;
}

let environment: DatabaseEnvironment;
let owner: pg.Pool;

beforeAll(async () =>
{
  // One connection, because the settings of the old version stay with it until the migration has run.
  environment = await startDatabaseEnvironment("1");
  owner = new pg.Pool({ connectionString: environment.connectionUrl("finances_owner"), max: 1 });
}, 300000);

afterAll(async () =>
{
  await owner.end();
  await environment.stop();
}, 300000);

async function forcedTables(): Promise<string[]>
{
  const { rows } = await owner.query<RelationRow>(
    `SELECT relname FROM pg_class WHERE relnamespace = 'services_finances'::regnamespace AND relkind = 'r'
      AND relforcerowsecurity ORDER BY 1`,
  );
  return rows.map(({ relname }) => relname);
}

it(
  "carries the rows of the version before across the change, and names the customer in every key and policy",
  async () =>
  {
    await owner.query(
      "SELECT set_config('app.application_id', 'p1', false), set_config('app.tenant_id', 'a1', false)",
    );
    for (const statement of seed) await owner.query(statement);
    const forcedBefore = await forcedTables();
    const counts: Record<string, number> = {};
    for (const table of tables)
    {
      counts[table] = (await owner.query<CountRow>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n
        ?? 0;
      expect(counts[table], table).toBeGreaterThan(0);
    }

    for (const sql of across) await owner.query(`BEGIN; ${sql} COMMIT;`);

    for (const table of tables)
    {
      const { rows } = await owner.query(
        `SELECT DISTINCT platform_id, tenant_id, agent_id FROM ${table}`,
      );
      // The platform keeps its id, and the customer of a row is the id its agent had.
      expect(rows, table).toEqual([{ platform_id: "p1", tenant_id: "a1", agent_id: "a1" }]);
      const { rows: kept } = await owner.query<CountRow>(`SELECT count(*)::int AS n FROM ${table}`);
      expect(kept[0]?.n, table).toBe(counts[table]);
    }
    // Nothing keeps the earlier words, and no key, index or policy tells agents of two customers apart by the agent alone.
    const { rows: old } = await owner.query<WhatRow>(
      `SELECT 'column ' || table_name || '.' || column_name AS what FROM information_schema.columns
      WHERE table_schema = 'services_finances' AND column_name = 'application_id'
     UNION ALL SELECT 'policy ' || policyname FROM pg_policies
      WHERE schemaname = 'services_finances' AND (qual ~ 'application_id' OR with_check ~ 'application_id')
     UNION ALL SELECT 'function ' || proname FROM pg_proc
      WHERE pronamespace = 'services_finances'::regnamespace AND prokind = 'f' AND pg_get_functiondef(oid) ~ 'application_id'`,
    );
    expect(old).toEqual([]);
    const { rows: alone } = await owner.query<ConstraintRow>(
      `SELECT conname FROM pg_constraint WHERE connamespace = 'services_finances'::regnamespace AND contype IN ('p', 'u', 'f')
      AND pg_get_constraintdef(oid) ~ 'platform_id' AND pg_get_constraintdef(oid) !~ 'platform_id, tenant_id'`,
    );
    expect(alone).toEqual([]);
    const { rows: policies } = await owner.query<PolicyRow>(
      `SELECT policyname FROM pg_policies WHERE schemaname = 'services_finances' AND policyname <> 'owner_access'
      AND (qual !~ 'app.tenant_id' OR with_check !~ 'app.tenant_id')`,
    );
    expect(policies).toEqual([]);
    // The rows were written to under the same forced security the tables had, and it is given back.
    expect(await forcedTables()).toEqual(forcedBefore);
  },
  120000,
);

/** Everything that tells the version before from this one: columns, keys, indexes, policies and functions. */
async function formOfSchema(): Promise<string>
{
  const { rows } = await owner.query<FormRow>(
    `SELECT 'column ' || table_name || '.' || column_name || ' ' || coalesce(column_default, '') AS form
       FROM information_schema.columns WHERE table_schema = 'services_finances'
     UNION ALL SELECT 'key ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid)
       FROM pg_constraint WHERE connamespace = 'services_finances'::regnamespace AND contype IN ('p', 'u', 'f')
     UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'services_finances'
     UNION ALL SELECT 'policy ' || tablename || ' ' || policyname || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '')
       FROM pg_policies WHERE schemaname = 'services_finances'
     UNION ALL SELECT 'function ' || pg_get_functiondef(oid) FROM pg_proc
       WHERE pronamespace = 'services_finances'::regnamespace AND prokind = 'f'
     ORDER BY 1`,
  );
  return rows.map(({ form }) => form).join("\n");
}

it(
  "goes back from the change with rows in place, finds nothing left under the new names, and changes nothing the second time",
  async () =>
  {
    // The first test left the rows across the change; the way back must bring the schema to what it was before it.
    const { rows: [rowsAcross] } = await owner.query<CountRow>(`SELECT count(*)::int AS n FROM cashbook`);
    expect(rowsAcross?.n).toBeGreaterThan(0);
    await owner.query(back);
    const { rows: [lookBack] } = await owner.query<LookRow>(look);
    expect(Object.values(lookBack ?? {}).map(Number)).toEqual(Object.values(lookBack ?? {}).map(() => 0));
    const formBack = await formOfSchema();
    expect(formBack).not.toMatch(/agent_id/);
    const { rows: kept } = await owner.query<CountRow>(`SELECT count(*)::int AS n FROM cashbook`);
    expect(kept[0]?.n).toBe(rowsAcross?.n);
    // A second run changes nothing.
    await owner.query(back);
    expect(await formOfSchema()).toBe(formBack);
    // And across again gives what the first time gave.
    for (const sql of across) await owner.query(`BEGIN; ${sql} COMMIT;`);
    const { rows: tenant } = await owner.query(`SELECT DISTINCT tenant_id FROM cashbook`);
    expect(tenant).toHaveLength(1);
  },
  120000,
);
