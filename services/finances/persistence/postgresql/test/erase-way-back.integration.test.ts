import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

function fileOf(path: string): string
{
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
}

const look = fileOf("way-back/V3/0-look.sql");
const back = fileOf("way-back/V3/1-functions.sql");
const forward = fileOf("migrations/V3__erase_agent.sql").replaceAll(
  "${flyway:defaultSchema}",
  "services_finances",
);

interface LookRow
{
  readonly functions_to_drop: string;
  readonly migrations_to_forget: string;
}

interface CountRow
{
  readonly n: number;
}

let environment: DatabaseEnvironment;
let owner: pg.Pool;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new pg.Pool({ connectionString: environment.connectionUrl("finances_owner"), max: 1 });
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

it("goes back from V3 by dropping its two functions and the version, changes nothing a second time, and comes forward again", async () =>
{
  expect(await looked()).toEqual({ functions_to_drop: "2", migrations_to_forget: "1" });

  await owner.query(back);
  expect(await looked()).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  await owner.query(back);
  expect(await looked()).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });

  // The migration written again, as Flyway would run it, gives the functions back.
  await owner.query(forward);
  expect((await looked())?.functions_to_drop).toBe("2");
  const { rows } = await owner.query<CountRow>(
    `SELECT count(*)::int AS n FROM information_schema.routine_privileges
      WHERE routine_schema = 'services_finances' AND grantee = 'finances_runtime'
        AND routine_name IN ('finance_agent_receipt_keys', 'finance_erase_agent')`,
  );
  expect(rows[0]?.n).toBe(2);
});
