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

/** A migration that only adds functions, with the way back that drops them and forgets its version. */
interface FunctionMigration
{
  readonly version: string;
  readonly look: string;
  readonly back: string;
  readonly forward: string;
  readonly functions: readonly string[];
}

function migrationOf(version: string, file: string, functions: readonly string[]): FunctionMigration
{
  return {
    version,
    look: fileOf(`way-back/V${version}/0-look.sql`),
    back: fileOf(`way-back/V${version}/1-functions.sql`),
    forward: fileOf(`migrations/${file}`).replaceAll("${flyway:defaultSchema}", "services_finances"),
    functions,
  };
}

const eraseTenant = migrationOf("4", "V4__erase_tenant.sql", [
  "finance_tenant_receipt_keys",
  "finance_erase_tenant",
]);
const eraseAgent = migrationOf("3", "V3__erase_agent.sql", [
  "finance_agent_receipt_keys",
  "finance_erase_agent",
]);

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

async function looked(migration: FunctionMigration): Promise<LookRow | undefined>
{
  return (await owner.query<LookRow>(migration.look)).rows[0];
}

async function grantedToRuntime(migration: FunctionMigration): Promise<number>
{
  const { rows } = await owner.query<CountRow>(
    `SELECT count(*)::int AS n FROM information_schema.routine_privileges
      WHERE routine_schema = 'services_finances' AND grantee = 'finances_runtime' AND routine_name = ANY($1)`,
    [migration.functions],
  );
  return rows[0]?.n ?? 0;
}

async function publicCanRun(migration: FunctionMigration): Promise<number>
{
  const { rows } = await owner.query<CountRow>(
    `SELECT count(*)::int AS n FROM information_schema.routine_privileges
      WHERE routine_schema = 'services_finances' AND grantee = 'PUBLIC' AND routine_name = ANY($1)`,
    [migration.functions],
  );
  return rows[0]?.n ?? 0;
}

/** The newer migration goes back first: Flyway does not run an older version again below one that came after it. */
async function goesBackAndForward(migration: FunctionMigration): Promise<void>
{
  expect(await looked(migration)).toEqual({ functions_to_drop: "2", migrations_to_forget: "1" });
  await owner.query(migration.back);
  expect(await looked(migration)).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  await owner.query(migration.back);
  expect(await looked(migration)).toEqual({ functions_to_drop: "0", migrations_to_forget: "0" });
  // The migration written again, as Flyway would run it, gives the functions back, for the runtime role alone.
  await owner.query(migration.forward);
  expect((await looked(migration))?.functions_to_drop).toBe("2");
  expect(await grantedToRuntime(migration)).toBe(2);
  expect(await publicCanRun(migration)).toBe(0);
}

it("goes back from V3 and from V4 by dropping their functions and their versions, and comes forward again", async () =>
{
  // V3 refuses to go back while V4 is in the history, so V4 goes first.
  await expect(owner.query(eraseAgent.back)).rejects.toThrow(/A migration came after V3/u);
  // The script opened its own transaction, and the refusal left it aborted.
  await owner.query("ROLLBACK");
  await goesBackAndForward(eraseTenant);
  await goesBackAndForward(eraseAgent);
});
