import { CamelCasePlugin, Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { PostgreSqlCityBatches } from "../src/infrastructure/postgresql/catalog/postgresql-city-batches.ts";
import { PostgreSqlRegions } from "../src/infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";

interface InsertedRegion
{
  readonly id: string;
}

const release = "2026-11-18.0";
let environment: DatabaseEnvironment | undefined;
let owner: Kysely<DB> | undefined;
let runtime: Kysely<DB> | undefined;

function ownerDatabase(): Kysely<DB>
{
  if (owner === undefined) throw new Error("PostgreSQL fixture is unavailable");
  return owner;
}

function runtimeDatabase(): Kysely<DB>
{
  if (runtime === undefined) throw new Error("PostgreSQL fixture is unavailable");
  return runtime;
}

async function insertBoundary(divisionId: string, polygon: string, parentId: string): Promise<string>
{
  const { rows: [row] } = await sql<InsertedRegion>`WITH boundary AS (
      SELECT public.ST_AsBinary(public.ST_GeomFromText(${polygon}, 4326)) AS wkb
    )
    INSERT INTO public.region (kind, name, parent_id, overture, overture_boundary_wkb)
    SELECT 'CITY', ${divisionId}, ${parentId}::uuid, jsonb_build_object('divisionId', ${divisionId}::text,
      'release', ${release}::text, 'sourceName', ${divisionId}::text, 'aliases', '[]'::jsonb,
      'boundaryDigest', encode(sha256(wkb), 'hex')), wkb FROM boundary RETURNING id`.execute(ownerDatabase());
  if (row === undefined) throw new Error("Expected a Region fixture");
  return row.id;
}

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  runtime = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
});

afterAll(async () =>
{
  await Promise.all([owner?.destroy(), runtime?.destroy()]);
});

it("reads regions with their country, boundaries and point classifications for many ids in one call", async () =>
{
  const database = ownerDatabase();
  const brazil = await database.insertInto("region").values({
    kind: "COUNTRY",
    name: "Brazil",
    countryCode: "BR",
  })
    .returning("id").executeTakeFirstOrThrow();
  const state = await database.insertInto("region").values({
    kind: "STATE",
    name: "State",
    parentId: brazil.id,
  })
    .returning("id").executeTakeFirstOrThrow();
  const first = await insertBoundary("first", "POLYGON((10 30,20 30,20 40,10 40,10 30))", state.id);
  const second = await insertBoundary("second", "POLYGON((30 30,40 30,40 40,30 40,30 30))", brazil.id);
  const invalid = await insertBoundary("invalid", "POLYGON((10 30,20 40,10 40,20 30,10 30))", state.id);
  const noBoundary = await database.insertInto("region").values({
    kind: "CITY",
    name: "No boundary",
    parentId: state.id,
  })
    .returning("id").executeTakeFirstOrThrow();
  const retired = await insertBoundary("retired", "POLYGON((50 30,60 30,60 40,50 40,50 30))", state.id);
  await sql`UPDATE public.region SET deleted_at = now() WHERE id = ${retired}::uuid`.execute(database);
  const unknown = "01900000-0000-7000-8000-000000000000";

  const batches = new PostgreSqlCityBatches(runtimeDatabase());
  const regions = await batches.readRegions([
    first,
    second,
    retired,
    noBoundary.id,
    state.id,
    brazil.id,
    unknown,
  ]);
  const byId = new Map(regions.map((region) => [region.id, region]));
  expect(regions).toHaveLength(6);
  expect(byId.get(first)).toMatchObject({ name: "first", kind: "CITY", countryCode: "BR", deleted: false });
  expect(byId.get(first)?.boundaryDigest).toMatch(/^[0-9a-f]{64}$/u);
  expect(byId.get(second)?.countryCode).toBe("BR");
  expect(byId.get(retired)?.deleted).toBe(true);
  expect(byId.get(noBoundary.id)?.boundaryDigest).toBeNull();
  expect(byId.get(state.id)?.countryCode).toBe("BR");
  expect(byId.get(brazil.id)?.countryCode).toBe("BR");
  await expect(batches.readRegions([])).resolves.toEqual([]);

  const boundaries = await batches.readBoundaries([first, second, invalid, noBoundary.id, retired, unknown]);
  expect(boundaries.map((boundary) => boundary.regionId).sort()).toEqual([first, second].sort());
  const firstBoundary = boundaries.find((boundary) => boundary.regionId === first);
  if (firstBoundary === undefined) throw new Error("Expected the first boundary");
  expect(firstBoundary.bbox).toEqual([10, 30, 20, 40]);
  expect(firstBoundary.revision).toMatchObject({ divisionId: "first", release });
  expect(firstBoundary.wkb.byteLength).toBeGreaterThan(0);

  const secondBoundary = boundaries.find((boundary) => boundary.regionId === second);
  if (secondBoundary === undefined) throw new Error("Expected the second boundary");
  const classified = await batches.classifyPoints([
    { regionId: first, revision: firstBoundary.revision, points: [[11, 31], [10, 35], [5, 30]] },
    { regionId: second, revision: secondBoundary.revision, points: [[35, 35], [11, 31]] },
    { regionId: first, revision: firstBoundary.revision, points: [] },
    { regionId: first, revision: { ...firstBoundary.revision, release: "2026-11-18.1" }, points: [[11, 31]] },
  ]);
  expect(classified).toEqual([
    { regionId: first, inside: [true, true, false] },
    { regionId: second, inside: [true, false] },
    { regionId: first, inside: [] },
    { regionId: first, inside: null },
  ]);
  // The one-city read the loads used before gives the same answer as the batch.
  const single = new PostgreSqlRegions(runtimeDatabase());
  await expect(single.classifyRegionPoints(first, firstBoundary.revision, [[11, 31], [10, 35], [5, 30]]))
    .resolves.toEqual([true, true, false]);
  await expect(batches.classifyPoints([])).resolves.toEqual([]);
});
