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

const look = fileOf("way-back/V16/0-look.sql");
const back = fileOf("way-back/V16/1-functions.sql");
const backFromV17 = fileOf("way-back/V17/1-share.sql");
const backFromV18 = fileOf("way-back/V18/1-function.sql");
const forward = fileOf("migrations/V16__erase_tenant.sql").replaceAll(
  "${flyway:defaultSchema}",
  "services_providers",
);

let environment: DatabaseEnvironment;
let owner: pg.Pool;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new pg.Pool({ connectionString: environment.connectionUrl("providers_owner"), max: 1 });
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
      WHERE routine_schema = 'services_providers' AND grantee = $1 AND routine_name = 'provider_erase_tenant'`,
    [grantee],
  );
  return rows[0]?.n ?? 0;
}

it("goes back from V16 by dropping its function and its version, refuses while a later one is in the history, and comes forward again", async () =>
{
  expect(await looked()).toEqual({ functions_to_drop: "1", migrations_to_forget: "1" });
  // V17 and V18 are in the history, so they go back first: V16 refuses while they are there.
  await expect(owner.query(back)).rejects.toThrow(/A migration came after V16/u);
  await owner.query("ROLLBACK");
  await owner.query(backFromV18);
  await owner.query(backFromV17);
  // A later version in the history stops it: Flyway does not run V16 again below it.
  await owner.query(
    `INSERT INTO services_providers.flyway_schema_history (installed_rank, version, description, type, script, checksum,
      installed_by, execution_time, success) SELECT max(installed_rank) + 1, '18', 'later', 'SQL', 'V18__later.sql', 0,
      'test', 0, true FROM services_providers.flyway_schema_history`,
  );
  await expect(owner.query(back)).rejects.toThrow(/A migration came after V16/u);
  await owner.query("ROLLBACK");
  await owner.query("DELETE FROM services_providers.flyway_schema_history WHERE version = '18'");
  await owner.query(back);
  expect(await looked()).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  await owner.query(back);
  expect(await looked()).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  // V18's way back, run again after the others, brings nothing back.
  await owner.query(backFromV18);
  expect((await looked())?.functions_to_drop).toBe("0");
  // The migration written again, as Flyway would run it, gives the function back, for the runtime role alone.
  await owner.query(forward);
  expect((await looked())?.functions_to_drop).toBe("1");
  expect(await grantsOn("providers_runtime")).toBe(1);
  expect(await grantsOn("PUBLIC")).toBe(0);
});
