import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

function fileOf(path: string): string
{
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
}

interface LookRow
{
  readonly functions_to_drop: string;
  readonly migrations_to_forget: string;
}

interface CountRow
{
  readonly n: number;
}

interface OwnerRightsRow
{
  readonly as_owner: boolean;
}

const look = fileOf("way-back/V22/0-look.sql");
const back = fileOf("way-back/V22/1-functions.sql");
const backFromAgents = fileOf("way-back/V21/1-names.sql");

function migrationOf(file: string): string
{
  return fileOf(`migrations/${file}`).replaceAll("${flyway:defaultSchema}", "services_reminders");
}
const forward = migrationOf("V22__erase_tenant.sql");
const acrossAgents = migrationOf("V21__agent_and_platform.sql");

let environment: DatabaseEnvironment;
let owner: pg.Pool;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new pg.Pool({ connectionString: environment.connectionUrl("reminders_owner"), max: 1 });
}, 300000);

afterAll(async () =>
{
  await owner.end();
  await environment.stop();
}, 300000);

async function looked(): Promise<LookRow | undefined>
{
  return (await owner.query<LookRow>(look)).rows[0];
}

async function grantsOn(grantee: string): Promise<number>
{
  const { rows } = await owner.query<CountRow>(
    `SELECT count(*)::int AS n FROM information_schema.routine_privileges
      WHERE routine_schema = 'services_reminders' AND grantee = $1 AND routine_name = 'reminder_erase_tenant'`,
    [grantee],
  );
  return rows[0]?.n ?? 0;
}

it("goes back from V22 by dropping its function and its version, refuses while a later one is in the history, and comes forward again", async () =>
{
  expect(await looked()).toEqual({ functions_to_drop: "1", migrations_to_forget: "1" });
  // A later version in the history stops it: Flyway does not run V22 again below it.
  await owner.query(
    `INSERT INTO services_reminders.flyway_schema_history (installed_rank, version, description, type, script, checksum,
      installed_by, execution_time, success) SELECT max(installed_rank) + 1, '23', 'later', 'SQL', 'V23__later.sql', 0,
      'test', 0, true FROM services_reminders.flyway_schema_history`,
  );
  await expect(owner.query(back)).rejects.toThrow(/A migration came after V22/u);
  await owner.query("ROLLBACK");
  await owner.query("DELETE FROM services_reminders.flyway_schema_history WHERE version = '23'");
  await owner.query(back);
  expect(await looked()).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  await owner.query(back);
  expect(await looked()).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  // The migration written again, as Flyway would run it, gives the function back, for the runtime role alone.
  await owner.query(forward);
  expect((await looked())?.functions_to_drop).toBe("1");
  expect(await grantsOn("reminders_runtime")).toBe(1);
  expect(await grantsOn("PUBLIC")).toBe(0);
});

/** Whether the function of that name, if there is one, runs with its owner's rights. */
async function runsAsOwner(name: string): Promise<readonly boolean[]>
{
  const { rows } = await owner.query<OwnerRightsRow>(
    `SELECT prosecdef AS as_owner FROM pg_proc
      WHERE pronamespace = 'services_reminders'::regnamespace AND proname = $1`,
    [name],
  );
  return rows.map((row) => row.as_owner);
}

it("goes back further through V21, which refuses while V22 is in the history, and a later run leaves the earlier function of the same name", async () =>
{
  // V22 is in place again from the test before, and its line in the history as Flyway would write it.
  await owner.query(
    `INSERT INTO services_reminders.flyway_schema_history (installed_rank, version, description, type, script,
      installed_by, execution_time, success) SELECT max(installed_rank) + 1, '22', 'erase tenant', 'SQL',
      'V22__erase_tenant.sql', 'test', 1, true FROM services_reminders.flyway_schema_history`,
  );
  await expect(owner.query(backFromAgents)).rejects.toThrow(/A migration came after V21/u);
  await owner.query("ROLLBACK");
  await owner.query(back);
  await owner.query(backFromAgents);
  // The function that erased one agent has the name again, and it is not V22's.
  expect(await runsAsOwner("reminder_erase_tenant")).toEqual([false]);
  expect(await looked()).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  await owner.query(back);
  expect(await runsAsOwner("reminder_erase_tenant")).toEqual([false]);
  await owner.query(`BEGIN; ${acrossAgents} COMMIT;`);
  await owner.query(forward);
  expect(await runsAsOwner("reminder_erase_agent")).toEqual([false]);
  expect(await runsAsOwner("reminder_erase_tenant")).toEqual([true]);
});
