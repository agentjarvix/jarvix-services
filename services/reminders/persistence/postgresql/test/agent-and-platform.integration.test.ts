import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

function sqlOf(path: string): string
{
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
}
const across = sqlOf("migrations/V21__agent_and_platform.sql").replaceAll(
  "${flyway:defaultSchema}",
  "services_reminders",
);
const look = sqlOf("way-back/V21/0-look.sql");
const back = sqlOf("way-back/V21/1-names.sql");
const backFromTogether = sqlOf("way-back/V20/split-notices.sql");

/** Every table that says whose a row is. */
const tables = [
  "reminder_list",
  "reminder",
  "reminder_alert",
  "reminder_talk_alert",
  "reminder_notice",
  "reminder_person_zone",
  "reminder_group_member",
  "routine",
] as const;

/** What the schema is made of, as the catalog tells it. */
const schemaParts = [
  `SELECT conrelid::regclass::text AS place, conname, pg_get_constraintdef(oid) AS made FROM pg_constraint
    WHERE connamespace = 'services_reminders'::regnamespace AND contype <> 'n' ORDER BY 1, 2`,
  "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'services_reminders' ORDER BY 1",
  `SELECT tablename, policyname, roles::text, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'services_reminders' ORDER BY 1, 2`,
  `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
    WHERE relnamespace = 'services_reminders'::regnamespace AND relkind = 'r' ORDER BY 1`,
  `SELECT proname, pg_get_functiondef(oid) AS made, proacl::text AS grants FROM pg_proc
    WHERE pronamespace = 'services_reminders'::regnamespace ORDER BY 1, 2`,
  `SELECT table_name, column_name, column_default, is_nullable FROM information_schema.columns
    WHERE table_schema = 'services_reminders' ORDER BY 1, 2`,
];

let environment: DatabaseEnvironment;
let owner: pg.Pool;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment("20");
  // One connection, because the scripts open and close their own transaction.
  owner = new pg.Pool({ connectionString: environment.connectionUrl("reminders_owner"), max: 1 });
}, 300000);

afterAll(async () =>
{
  await owner.end();
  await environment.stop();
}, 300000);

async function schema(): Promise<unknown>
{
  const parts: unknown[] = [];
  for (const query of schemaParts) parts.push((await owner.query(query)).rows);
  return parts;
}

/** Every row of every table, by its columns' names. */
async function rows(): Promise<Record<string, unknown>>
{
  const kept: Record<string, unknown> = {};
  for (const table of tables)
  {
    kept[table] =
      (await owner.query(`SELECT to_jsonb(item) AS item FROM ${table} AS item ORDER BY to_jsonb(item)::text`))
        .rows;
  }
  return kept;
}

/** Flyway's own way: the file in one transaction, and its line in the history. */
async function goAcross(): Promise<void>
{
  await owner.query(`BEGIN; ${across} COMMIT;`);
  await owner.query(
    `INSERT INTO flyway_schema_history (installed_rank, version, description, type, script, installed_by,
      execution_time, success)
    SELECT max(installed_rank) + 1, '21', 'agent and platform', 'SQL', 'V21__agent_and_platform.sql', 'test', 1, true
    FROM flyway_schema_history`,
  );
}

async function refusal(sql: string): Promise<string>
{
  try
  {
    await owner.query(sql);
    return "";
  }
  catch (error)
  {
    await owner.query("ROLLBACK");
    return String(error);
  }
}

it("refuses a row whose parent does not exist, though forced row-level security once let it in", async () =>
{
  // A foreign key added with no policy for the owner accepts it: the check of the rows it finds sees none.
  const orphan = `
    ALTER TABLE reminder DROP CONSTRAINT reminder_list_fkey;
    INSERT INTO reminder (application_id, tenant_id, list_id, title)
      VALUES ('app', 't-1', '00000000-0000-4000-8000-000000000001', 'Sem lista');
    DROP POLICY owner_access ON reminder;
    DROP POLICY owner_access ON reminder_list;
    ALTER TABLE reminder ADD CONSTRAINT reminder_list_fkey FOREIGN KEY (application_id, tenant_id, list_id)
      REFERENCES reminder_list (application_id, tenant_id, id) ON DELETE CASCADE;
    CREATE POLICY owner_access ON reminder TO reminders_owner USING (true);
    CREATE POLICY owner_access ON reminder_list TO reminders_owner USING (true);`;
  const before = await schema();
  expect(await refusal(`BEGIN; ${orphan} ROLLBACK;`)).toBe("");
  expect(await refusal(`BEGIN; ${orphan} ${across} ROLLBACK;`)).toMatch(
    /violates foreign key constraint "reminder_list_fkey"/u,
  );
  expect(await schema()).toEqual(before);
});

it("takes the rows of V20 across V21 and back, and leaves the schema as it was", async () =>
{
  await owner.query(`
    INSERT INTO reminder_list (application_id, tenant_id, owner_id, owner_kind, name)
      VALUES ('app', 't-1', 'ana', 'PERSON', 'Casa'), ('app', 't-2', 'ana', 'PERSON', 'Casa');
    INSERT INTO reminder (application_id, tenant_id, list_id, title)
      SELECT application_id, tenant_id, id, 'Comprar leite' FROM reminder_list;
    INSERT INTO reminder (application_id, tenant_id, list_id, title, parent_reminder_id)
      SELECT application_id, tenant_id, list_id, 'Desnatado', id FROM reminder;
    INSERT INTO reminder_alert (application_id, tenant_id, reminder_id, recipient_id, due_at, insist_until_confirmed,
        idempotency_key)
      SELECT application_id, tenant_id, id, 'ana', '2999-01-01T12:00:00Z', false, 'alert:' || id FROM reminder;
    INSERT INTO reminder_talk_alert (application_id, tenant_id, reminder_id, alert_index, recipient_id, target_person_id)
      SELECT application_id, tenant_id, id, 0, 'ana', 'bia' FROM reminder;
    INSERT INTO reminder_notice (id, application_id, tenant_id, body, next_attempt_at)
      SELECT id, application_id, tenant_id, jsonb_build_object('id', id, 'externalTenantId', tenant_id)::text, now()
      FROM reminder;
    INSERT INTO reminder_notice (application_id, tenant_id, id, body, next_attempt_at)
      VALUES ('app', 't-2', '00000000-0000-4000-8000-000000000002', '{"id":"00000000-0000-4000-8000-000000000002",
        "event":"reminder.due_together","externalTenantId":"t-2","payload":{"reminders":[{"title":"Um"},{"title":"Dois"}]}}',
        now());
    INSERT INTO reminder_person_zone (application_id, tenant_id, person_id, time_zone)
      VALUES ('app', 't-1', 'ana', 'Europe/Lisbon'), ('app', 't-2', 'ana', 'Asia/Tokyo');
    INSERT INTO reminder_group_member (application_id, tenant_id, group_id, person_id)
      VALUES ('app', 't-1', 'casa', 'ana'), ('app', 't-2', 'casa', 'ana');
    INSERT INTO routine (application_id, tenant_id, owner_id, owner_kind, created_by_id, name, instructions, starts_on,
        run_time, recurrence, time_zone, next_run_at)
      SELECT 'app', agent, 'ana', 'PERSON', 'ana', 'Resumo', 'Faça o resumo', '2999-01-01', '09:00',
        '{"frequency":"DAILY","interval":1}', 'UTC', '2999-01-01T09:00:00Z' FROM (VALUES ('t-1'), ('t-2')) AS made (agent)`);
  const [schemaBefore, rowsBefore] = [await schema(), await rows()];
  for (const table of tables) expect(rowsBefore[table], table).not.toEqual([]);

  await goAcross();
  for (const table of tables)
  {
    const { rows: whose } = await owner.query(
      `SELECT DISTINCT platform_id, tenant_id, agent_id FROM ${table} ORDER BY agent_id`,
    );
    expect(whose, table).toEqual([
      { platform_id: "app", tenant_id: "t-1", agent_id: "t-1" },
      { platform_id: "app", tenant_id: "t-2", agent_id: "t-2" },
    ]);
  }
  const schemaAcross = await schema();
  // Nothing tells agents apart without their customer, and nothing keeps the earlier word.
  expect(JSON.stringify(schemaAcross)).not.toContain("application_id");
  const { rows: alone } = await owner.query(`SELECT conname FROM pg_constraint
    WHERE connamespace = 'services_reminders'::regnamespace AND contype IN ('p', 'u', 'f')
      AND pg_get_constraintdef(oid) ~ 'agent_id' AND pg_get_constraintdef(oid) !~ 'tenant_id, agent_id'`);
  expect(alone).toEqual([]);

  // A notice made by the newer version names the agent apart; one made before does not.
  await owner.query(
    `UPDATE reminder_notice SET body = jsonb_set(body::jsonb, '{externalAgentId}', to_jsonb(agent_id))::text
    WHERE agent_id = 't-1'`,
  );
  expect((await owner.query(look)).rows).toEqual([{
    agent_ids_of_two_customers: "0",
    waiting_notices_to_rename: "2",
    tables_to_rename: "8",
    migrations_to_forget: "1",
  }]);
  for (const time of ["first", "second"])
  {
    expect(await refusal(back), time).toBe("");
    expect(await schema(), time).toEqual(schemaBefore);
    expect(await rows(), time).toEqual(rowsBefore);
    expect((await owner.query(look)).rows, time).toEqual([{
      agent_ids_of_two_customers: "0",
      waiting_notices_to_rename: "0",
      tables_to_rename: "0",
      migrations_to_forget: "0",
    }]);
  }
  // From there V20's own way back runs as it is.
  expect(await refusal(backFromTogether)).toBe("");
  const { rows: told } = await owner.query(`SELECT tenant_id, body::jsonb ->> 'event' AS event,
      body::jsonb -> 'payload' ->> 'title' AS title FROM reminder_notice
    WHERE body::jsonb ? 'event' ORDER BY title`);
  expect(told).toEqual([
    { tenant_id: "t-2", event: "reminder.due", title: "Dois" },
    { tenant_id: "t-2", event: "reminder.due", title: "Um" },
  ]);
  await goAcross();
  expect(await schema()).toEqual(schemaAcross);

  // Two customers with the same agent id cannot go back: the earlier version would make them one.
  await owner.query(`INSERT INTO reminder_list (platform_id, tenant_id, agent_id, owner_id, owner_kind, name)
    VALUES ('app', 'another', 't-1', 'ana', 'PERSON', 'Casa')`);
  expect((await owner.query(look)).rows).toMatchObject([{ agent_ids_of_two_customers: "1" }]);
  expect(await refusal(back)).toContain("1 agent ids are of two customers");
  expect(await schema()).toEqual(schemaAcross);
}, 60000);
