import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import {
  PostgreSqlGooglePlacesQuota,
  PostgreSqlTavilyQuota,
} from "../src/infrastructure/postgresql/quota/postgresql-search-quota.ts";

let database: DatabaseEnvironment;
let pool: pg.Pool;
let owner: pg.Pool;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  pool = new pg.Pool({ connectionString: database.connectionUrl("providers"), max: 4 });
  owner = new pg.Pool({ connectionString: database.connectionUrl("providers_owner"), max: 1 });
}, 300000);

afterAll(async () =>
{
  await pool.end();
  await owner.end();
  await database.stop();
}, 300000);

it("reserves Google Places requests up to the monthly cap, one per call, even called at once", async () =>
{
  const quota = new PostgreSqlGooglePlacesQuota(pool);
  const admissions = await Promise.all(Array.from({ length: 5 }, () => quota.reserve(3, 5000)));
  expect(admissions.filter((admission) => admission === "RESERVED")).toHaveLength(3);
  expect(admissions.filter((admission) => admission === "EXHAUSTED")).toHaveLength(2);
  await expect(quota.reserve(0, 5000)).rejects.toThrow(RangeError);
});

it("counts Tavily reservations up to the cap and stops for the month once the provider refuses", async () =>
{
  const quota = new PostgreSqlTavilyQuota(pool);
  const first = await quota.reserve(2);
  expect(first).not.toBeNull();
  expect(await quota.reserve(2)).not.toBeNull();
  expect(await quota.reserve(2)).toBeNull();
  await owner.query("TRUNCATE public.tavily_quota");
  const again = await quota.reserve(5);
  if (again === null) throw new Error("Expected a reservation");
  await quota.exhaust(again);
  expect(await quota.reserve(5)).toBeNull();
});

it("enforces a shared cap for each Google billing month across replicas and starts a new month empty", async () =>
{
  await owner.query("TRUNCATE public.google_places_quota_reservation");
  const second = new pg.Pool({ connectionString: database.connectionUrl("providers"), max: 2 });
  try
  {
    const firstReplica = new PostgreSqlGooglePlacesQuota(pool);
    const secondReplica = new PostgreSqlGooglePlacesQuota(second);
    const admissions = await Promise.all([firstReplica.reserve(1, 5000), secondReplica.reserve(1, 5000)]);
    expect([...admissions].sort()).toEqual(["EXHAUSTED", "RESERVED"]);
    const periods = await owner.query(
      `SELECT month_start = date_trunc('month', statement_timestamp() AT TIME ZONE 'America/Los_Angeles')::date
         AS in_billing_month
       FROM public.google_places_quota_reservation`,
    );
    expect(periods.rows).toEqual([{ in_billing_month: true }]);
    await owner.query(
      "UPDATE public.google_places_quota_reservation SET month_start = month_start - interval '1 month'",
    );
    await expect(secondReplica.reserve(1, 5000)).resolves.toBe("RESERVED");
    await expect(firstReplica.reserve(1, 5000)).resolves.toBe("EXHAUSTED");
    await expect(firstReplica.reserve(1001, 5000)).rejects.toThrow(RangeError);
  }
  finally
  {
    await second.end();
  }
});
