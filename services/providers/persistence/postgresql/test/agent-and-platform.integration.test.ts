import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

function sqlOf(path: string): string
{
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8").replaceAll(
    "${flyway:defaultSchema}",
    "services_providers",
  );
}

/** The migrations of the model's change, in the order Flyway runs them. */
const across = ["migrations/V15__agent_and_platform.sql"].map(sqlOf);

/** Every table that says whose a row is, and one row of each, written as the version before wrote it. */
const tables = ["neighbors_offer", "provider_history", "provider_preference"] as const;
const seed = [
  "INSERT INTO neighbors_offer (work_reference) VALUES ('work-1')",
  "INSERT INTO provider_history (case_reference, provider_id, person_id, result) VALUES ('case-1', '11111111-1111-7111-8111-111111111111', 'person-1', 'RESOLVED')",
  "INSERT INTO provider_preference (owner_id, owner_kind, provider_id, preference) VALUES ('person-1', 'PERSON', '11111111-1111-7111-8111-111111111111', 'PREFER')",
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
  return readFileSync(fileURLToPath(new URL(`../way-back/V15/${name}`, import.meta.url)), "utf8");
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
  environment = await startDatabaseEnvironment("14");
  owner = new pg.Pool({ connectionString: environment.connectionUrl("providers_owner"), max: 1 });
}, 300000);

afterAll(async () =>
{
  await owner.end();
  await environment.stop();
}, 300000);

async function forcedTables(): Promise<string[]>
{
  const { rows } = await owner.query<RelationRow>(
    `SELECT relname FROM pg_class WHERE relnamespace = 'services_providers'::regnamespace AND relkind = 'r'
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
      WHERE table_schema = 'services_providers' AND column_name = 'application_id'
     UNION ALL SELECT 'policy ' || policyname FROM pg_policies
      WHERE schemaname = 'services_providers' AND (qual ~ 'application_id' OR with_check ~ 'application_id')
     UNION ALL SELECT 'function ' || proname FROM pg_proc
      WHERE pronamespace = 'services_providers'::regnamespace AND prokind = 'f' AND pg_get_functiondef(oid) ~ 'application_id'`,
    );
    expect(old).toEqual([]);
    const { rows: alone } = await owner.query<ConstraintRow>(
      `SELECT conname FROM pg_constraint WHERE connamespace = 'services_providers'::regnamespace AND contype IN ('p', 'u', 'f')
      AND pg_get_constraintdef(oid) ~ 'platform_id' AND pg_get_constraintdef(oid) !~ 'platform_id, tenant_id'`,
    );
    expect(alone).toEqual([]);
    const { rows: policies } = await owner.query<PolicyRow>(
      `SELECT policyname FROM pg_policies WHERE schemaname = 'services_providers' AND policyname <> 'owner_access'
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
       FROM information_schema.columns WHERE table_schema = 'services_providers'
     UNION ALL SELECT 'key ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid)
       FROM pg_constraint WHERE connamespace = 'services_providers'::regnamespace AND contype IN ('p', 'u', 'f')
     UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'services_providers'
     UNION ALL SELECT 'policy ' || tablename || ' ' || policyname || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '')
       FROM pg_policies WHERE schemaname = 'services_providers'
     UNION ALL SELECT 'function ' || pg_get_functiondef(oid) FROM pg_proc
       WHERE pronamespace = 'services_providers'::regnamespace AND prokind = 'f'
     ORDER BY 1`,
  );
  return rows.map(({ form }) => form).join("\n");
}

it(
  "goes back from the change with rows in place, finds nothing left under the new names, and changes nothing the second time",
  async () =>
  {
    // The first test left the rows across the change; the way back must bring the schema to what it was before it.
    const { rows: [rowsAcross] } = await owner.query<CountRow>(
      `SELECT count(*)::int AS n FROM provider_history`,
    );
    expect(rowsAcross?.n).toBeGreaterThan(0);
    await owner.query(back);
    const { rows: [lookBack] } = await owner.query<LookRow>(look);
    expect(Object.values(lookBack ?? {}).map(Number)).toEqual(Object.values(lookBack ?? {}).map(() => 0));
    const formBack = await formOfSchema();
    expect(formBack).not.toMatch(/agent_id/);
    const { rows: kept } = await owner.query<CountRow>(`SELECT count(*)::int AS n FROM provider_history`);
    expect(kept[0]?.n).toBe(rowsAcross?.n);
    // A second run changes nothing.
    await owner.query(back);
    expect(await formOfSchema()).toBe(formBack);
    // And across again gives what the first time gave.
    for (const sql of across) await owner.query(`BEGIN; ${sql} COMMIT;`);
    const { rows: tenant } = await owner.query(`SELECT DISTINCT tenant_id FROM provider_history`);
    expect(tenant).toHaveLength(1);
  },
  120000,
);
