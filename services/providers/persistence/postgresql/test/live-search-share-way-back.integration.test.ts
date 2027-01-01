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
  readonly tables_to_drop: string;
  readonly columns_to_drop: string;
  readonly migrations_to_forget: string;
}

interface CountRow
{
  readonly n: number;
}

interface ForcedRow
{
  readonly forced: boolean;
}

const look = fileOf("way-back/V17/0-look.sql");
const back = fileOf("way-back/V17/1-share.sql");
const backFromV18 = fileOf("way-back/V18/1-function.sql");
const forward = fileOf("migrations/V17__live_search_share.sql").replaceAll(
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

it("goes back from V17 by dropping the customers' count and the month's two numbers and its version, refuses while a later one is in the history, and comes forward again", async () =>
{
  expect(await looked()).toEqual({ tables_to_drop: "1", columns_to_drop: "2", migrations_to_forget: "1" });
  // The web source's own count of the month is the service's and stays when the version goes back.
  await owner.query(
    "INSERT INTO services_providers.tavily_quota (month_start, reservations, shared_reservations) VALUES ('2026-12-01', 7, 3)",
  );
  // V18 is in the history, so it goes back first.
  await owner.query(backFromV18);
  // A later version in the history stops it: Flyway does not run V17 again below it.
  await owner.query(
    `INSERT INTO services_providers.flyway_schema_history (installed_rank, version, description, type, script, checksum,
      installed_by, execution_time, success) SELECT max(installed_rank) + 1, '18', 'later', 'SQL', 'V18__later.sql', 0,
      'test', 0, true FROM services_providers.flyway_schema_history`,
  );
  await expect(owner.query(back)).rejects.toThrow(/A migration came after V17/u);
  await owner.query("ROLLBACK");
  await owner.query("DELETE FROM services_providers.flyway_schema_history WHERE version = '18'");
  await owner.query(back);
  expect(await looked()).toEqual({ tables_to_drop: "0", columns_to_drop: "0", migrations_to_forget: "0" });
  expect(
    (await owner.query<CountRow>(
      "SELECT reservations AS n FROM services_providers.tavily_quota WHERE month_start = '2026-12-01'",
    )).rows[0]?.n,
  ).toBe(7);
  await owner.query(back);
  expect(await looked()).toEqual({ tables_to_drop: "0", columns_to_drop: "0", migrations_to_forget: "0" });
  // The migration written again, as Flyway would run it, gives the table and the numbers back, with the row-level
  // security forced and no way for the runtime role to delete a count.
  await owner.query(forward);
  expect((await looked())?.tables_to_drop).toBe("1");
  expect((await looked())?.columns_to_drop).toBe("2");
  const { rows } = await owner.query<ForcedRow>(
    "SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = 'services_providers.live_search_use'::regclass",
  );
  expect(rows[0]?.forced).toBe(true);
  const privileges = await owner.query<CountRow>(
    `SELECT count(*)::int AS n FROM information_schema.role_table_grants
      WHERE table_schema = 'services_providers' AND table_name = 'live_search_use' AND grantee = 'providers_runtime'
        AND privilege_type IN ('DELETE', 'TRUNCATE')`,
  );
  expect(privileges.rows[0]?.n).toBe(0);
});
