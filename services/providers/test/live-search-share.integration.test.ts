import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import type {
  LiveSearchAdmission,
  LiveSearchShareSettings,
} from "../src/domain/repositories/provider/i-live-search-share.ts";
import { PostgreSqlLiveSearchShare } from "../src/infrastructure/postgresql/quota/postgresql-live-search-share.ts";

interface CountRow
{
  readonly n: number;
}

interface PoolRow
{
  readonly shared_reservations: number;
  readonly reserved_reservations: number;
}

const settings: LiveSearchShareSettings = {
  monthlyTotal: 12,
  reserve: 4,
  perCustomer: 3,
  reservedPlatformIds: ["assistant"],
};

let database: DatabaseEnvironment;
let pool: pg.Pool;
let owner: pg.Pool;
let share: PostgreSqlLiveSearchShare;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  pool = new pg.Pool({ connectionString: database.connectionUrl("providers"), max: 8 });
  owner = new pg.Pool({ connectionString: database.connectionUrl("providers_owner"), max: 1 });
  share = new PostgreSqlLiveSearchShare(pool, settings);
}, 300000);

afterAll(async () =>
{
  await pool.end();
  await owner.end();
  await database.stop();
}, 300000);

async function reset(): Promise<void>
{
  // TRUNCATE, because the owner is bound by the forced row-level security and a DELETE would remove nothing.
  await owner.query("TRUNCATE live_search_use");
  await owner.query("DELETE FROM tavily_quota");
}

/** What the runtime role reads of one customer's count: the only way to see it, since the owner is bound too. */
async function countOf(platformId: string, tenantId: string): Promise<number>
{
  const client = await pool.connect();
  try
  {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.platform_id', $1, true), set_config('app.tenant_id', $2, true)",
      [
        platformId,
        tenantId,
      ],
    );
    const { rows } = await client.query<CountRow>(
      "SELECT coalesce(sum(reservations), 0)::int AS n FROM live_search_use",
    );
    await client.query("ROLLBACK");
    return rows[0]?.n ?? 0;
  }
  finally
  {
    client.release();
  }
}

async function admitMany(platformId: string, tenantId: string, times: number): Promise<LiveSearchAdmission[]>
{
  const answers: LiveSearchAdmission[] = [];
  for (let index = 0; index < times; index++) answers.push(await share.admit({ platformId, tenantId }));
  return answers;
}

async function pools(): Promise<PoolRow>
{
  const row =
    (await owner.query<PoolRow>("SELECT shared_reservations, reserved_reservations FROM tavily_quota"))
      .rows[0];
  if (row === undefined) throw new Error("no month row");
  return row;
}

it("holds one customer to its own most, and leaves another customer of the same platform its own", async () =>
{
  await reset();
  expect(await admitMany("shop", "customer-a", 5)).toEqual([
    "ADMITTED",
    "ADMITTED",
    "ADMITTED",
    "REFUSED",
    "REFUSED",
  ]);
  expect(await admitMany("shop", "customer-b", 1)).toEqual(["ADMITTED"]);
  expect(await pools()).toEqual({ shared_reservations: 4, reserved_reservations: 0 });
});

it("counts two platforms that use the same customer id one apart", async () =>
{
  await reset();
  expect(await admitMany("shop-one", "same-id", 3)).toEqual(["ADMITTED", "ADMITTED", "ADMITTED"]);
  expect(await admitMany("shop-one", "same-id", 1)).toEqual(["REFUSED"]);
  // The other platform's customer, with the same id, has used nothing of the first one's.
  expect(await admitMany("shop-two", "same-id", 3)).toEqual(["ADMITTED", "ADMITTED", "ADMITTED"]);
  expect(await countOf("shop-one", "same-id")).toBe(3);
  expect(await countOf("shop-two", "same-id")).toBe(3);
});

it("stops the customers together at the total less the reserve, while a new customer is still under its own most", async () =>
{
  await reset();
  // The pool the customers share is 12 - 4 = 8: customers a, b and c take 3, 3 and 2, and d is under its own most.
  expect(await admitMany("shop", "customer-a", 3)).toEqual(["ADMITTED", "ADMITTED", "ADMITTED"]);
  expect(await admitMany("shop", "customer-b", 3)).toEqual(["ADMITTED", "ADMITTED", "ADMITTED"]);
  expect(await admitMany("shop", "customer-c", 3)).toEqual(["ADMITTED", "ADMITTED", "REFUSED"]);
  expect(await admitMany("shop", "customer-d", 1)).toEqual(["REFUSED"]);
  expect(await pools()).toEqual({ shared_reservations: 8, reserved_reservations: 0 });
});

it("keeps the reserve for the named platform, which then goes on into what the customers have not used", async () =>
{
  await reset();
  // The customers use the whole pool: the reserved platform still has its four, and nothing more.
  await admitMany("shop", "customer-a", 3);
  await admitMany("shop", "customer-b", 3);
  await admitMany("shop", "customer-c", 2);
  expect(await admitMany("assistant", "tenant-1", 6)).toEqual([
    "ADMITTED",
    "ADMITTED",
    "ADMITTED",
    "ADMITTED",
    "REFUSED",
    "REFUSED",
  ]);
  expect(await pools()).toEqual({ shared_reservations: 8, reserved_reservations: 4 });
  // A month the customers did not use: the reserved platform takes its reserve, then the shared pool, not held to the
  // customers' own most.
  await reset();
  expect(await admitMany("assistant", "tenant-1", 10)).toEqual(
    Array.from({ length: 10 }, (): LiveSearchAdmission => "ADMITTED"),
  );
  expect(await pools()).toEqual({ shared_reservations: 6, reserved_reservations: 4 });
});

it("gives the very last place to only one of two admissions at once", async () =>
{
  await reset();
  // The pool is 8 and 7 are used: eight customers ask at the same time for what is left.
  await admitMany("shop", "customer-a", 3);
  await admitMany("shop", "customer-b", 3);
  await admitMany("shop", "customer-c", 1);
  const answers = await Promise.all(
    [
      "customer-d",
      "customer-e",
      "customer-f",
      "customer-g",
      "customer-h",
      "customer-i",
      "customer-j",
      "customer-k",
    ]
      .map((tenantId) => share.admit({ platformId: "shop", tenantId })),
  );
  expect(answers.filter((answer) => answer === "ADMITTED")).toHaveLength(1);
  expect(await pools()).toEqual({ shared_reservations: 8, reserved_reservations: 0 });
});

it("lets the runtime see only its own customer's count, and raise it by no other means than the admission", async () =>
{
  await reset();
  await admitMany("shop", "customer-a", 2);
  await admitMany("shop", "customer-b", 1);
  const client = await pool.connect();
  try
  {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.platform_id', 'shop', true), set_config('app.tenant_id', 'customer-a', true)",
    );
    const seen = await client.query<CountRow>("SELECT reservations AS n FROM live_search_use");
    expect(seen.rows).toEqual([{ n: 2 }]);
    // It may raise the count, but not lower it, delete it or change what it names.
    await expect(client.query("DELETE FROM live_search_use")).rejects.toThrow(/permission denied/u);
    await client.query("ROLLBACK");
  }
  finally
  {
    client.release();
  }
});

it("is left alone by the erasure of a customer: the count names no person", async () =>
{
  await reset();
  await admitMany("shop", "customer-a", 2);
  const client = await pool.connect();
  try
  {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.platform_id', 'shop', true), set_config('app.tenant_id', 'customer-a', true)",
    );
    await client.query("SELECT provider_erase_tenant()");
    await client.query("COMMIT");
  }
  finally
  {
    client.release();
  }
  expect(await countOf("shop", "customer-a")).toBe(2);
});
