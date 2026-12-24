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
