import { CamelCasePlugin, CompiledQuery, Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { expect, it } from "vitest";
import { startDatabaseEnvironment } from "../persistence/postgresql/support/database-environment.ts";
import { PostgreSqlRegions } from "../src/infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";

interface InsertedRegion
{
  readonly id: string;
}

it(
  "classifies points and finds cities sharing a boundary segment in the canonical PostGIS catalog",
  async () =>
  {
    const environment = await startDatabaseEnvironment();
    let neighborQuery: CompiledQuery | undefined;
    const database = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") }),
      }),
      plugins: [new CamelCasePlugin()],
      log(event)
      {
        if (event.level === "query" && event.query.sql.includes("nearby_cities AS MATERIALIZED"))
        {
          neighborQuery = event.query;
        }
      },
    });
    const runtimeDatabase = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: environment.connectionUrl("cities") }),
      }),
      plugins: [new CamelCasePlugin()],
    });
    try
    {
      const brazil = await database.insertInto("region").values({ kind: "COUNTRY", name: "Brazil" })
        .returning("id").executeTakeFirstOrThrow();
      const otherCountry = await database.insertInto("region").values({
        kind: "COUNTRY",
        name: "Other country",
      })
        .returning("id").executeTakeFirstOrThrow();
      const state = await database.insertInto("region")
        .values({ kind: "STATE", name: "State", parentId: brazil.id }).returning("id")
        .executeTakeFirstOrThrow();
      const release = "2026-11-18.0";
      const insertBoundary = async (divisionId: string, polygon: string, parentId = state.id) =>
      {
        const { rows: [row] } = await sql<InsertedRegion>`WITH boundary AS (
        SELECT public.ST_AsBinary(public.ST_GeomFromText(${polygon}, 4326)) AS wkb
      )
      INSERT INTO public.region (kind, name, parent_id, overture, overture_boundary_wkb)
      SELECT 'CITY', ${divisionId}, ${parentId}::uuid, jsonb_build_object('divisionId', ${divisionId}::text,
        'release', ${release}::text, 'sourceName', ${divisionId}::text, 'aliases', '[]'::jsonb,
        'boundaryDigest', encode(sha256(wkb), 'hex')), wkb FROM boundary RETURNING id`.execute(database);
        if (row === undefined) throw new Error("Expected a Region fixture");
        return row.id;
      };
      const repository = new PostgreSqlRegions(database);
      const polygon = await insertBoundary("polygon", "POLYGON((10 30,20 30,20 40,10 40,10 30))");
      const polygonBoundary = await repository.readRegionBoundary(polygon);
      if (polygonBoundary === null) throw new Error("Expected the polygon boundary");
      expect(polygonBoundary.bbox).toEqual([10, 30, 20, 40]);
      await expect(
        repository.classifyRegionPoints(polygon, polygonBoundary.revision, [[11, 31], [10, 35], [5, 30]]),
      )
        .resolves.toEqual([true, true, false]);

      const multiPolygon = await insertBoundary(
        "multipolygon",
        "MULTIPOLYGON(((10 30,20 30,20 40,10 40,10 30),(12 32,18 32,18 38,12 38,12 32)),((21 31,23 31,23 33,21 33,21 31)))",
      );
      const boundary = await repository.readRegionBoundary(multiPolygon);
      if (boundary === null) throw new Error("Expected the multipolygon boundary");
      expect(boundary.revision).toMatchObject({ divisionId: "multipolygon", release });
      expect(boundary.bbox).toEqual([10, 30, 23, 40]);
      await expect(repository.classifyRegionPoints(multiPolygon, boundary.revision, [
        [11, 31],
        [12, 32],
        [15, 35],
        [10, 30],
        [22, 32],
        [21, 32],
        [0, 0],
        [11, 31],
      ])).resolves.toEqual([true, false, false, true, true, true, false, true]);
      await expect(repository.classifyRegionPoints(multiPolygon, boundary.revision, [])).resolves.toEqual([]);
      await expect(repository.classifyRegionPoints(multiPolygon, boundary.revision, [[181, 0]])).rejects
        .toThrow();

      await sql`UPDATE public.region SET overture = jsonb_set(overture, '{release}', '"2026-11-18.1"')
      WHERE id = ${multiPolygon}::uuid`.execute(database);
      await expect(repository.classifyRegionPoints(multiPolygon, boundary.revision, [])).resolves.toBeNull();
      await sql`UPDATE public.region SET deleted_at = now() WHERE id = ${polygon}::uuid`.execute(database);
      await expect(repository.readRegionBoundary(polygon)).resolves.toBeNull();

      const invalid = await insertBoundary("invalid", "POLYGON((10 30,20 40,10 40,20 30,10 30))");
      await expect(repository.readRegionBoundary(invalid)).resolves.toBeNull();

      const origin = await insertBoundary("origin", "POLYGON((0 0,2 0,2 2,0 2,0 0))");
      const neighbor = await insertBoundary("shared border", "POLYGON((2 0,3 0,3 2,2 2,2 0))", brazil.id);
      await insertBoundary("point contact", "POLYGON((2 2,3 3,3 4,2 2))");
      await insertBoundary("overlap", "POLYGON((1 0,3 0,3 2,1 2,1 0))");
      await insertBoundary("other country", "POLYGON((-1 0,0 0,0 2,-1 2,-1 0))", otherCountry.id);
      const retired = await insertBoundary("retired", "POLYGON((0 -1,2 -1,2 0,0 0,0 -1))");
      await sql`UPDATE public.region SET deleted_at = now() WHERE id = ${retired}::uuid`.execute(database);
      const missing = await database.insertInto("region").values({
        kind: "CITY",
        name: "Missing",
        parentId: state.id,
      })
        .returning("id").executeTakeFirstOrThrow();

      const runtime = new PostgreSqlRegions(runtimeDatabase);
      expect((await runtime.readNeighboringCities(origin)).map((region) => region.id)).toEqual([neighbor]);
      expect((await runtime.readNeighboringCities(neighbor)).map((region) => region.id)).toEqual([origin]);
      await expect(runtime.readNeighboringCities(missing.id)).resolves.toEqual([]);
      await expect(runtime.readNeighboringCities(invalid)).resolves.toEqual([]);

      await sql`WITH fixtures AS (
      SELECT 'fixture-' || number AS name, public.ST_AsBinary(public.ST_MakeEnvelope(
        30 + (number % 100) * 0.01, 30 + (number / 100) * 0.01,
        30.005 + (number % 100) * 0.01, 30.005 + (number / 100) * 0.01, 4326
      )) AS wkb FROM generate_series(1, 10000) number
    ) INSERT INTO public.region (kind, name, parent_id, overture, overture_boundary_wkb)
    SELECT 'CITY', name, ${state.id}::uuid, jsonb_build_object('divisionId', name,
      'release', ${release}::text, 'sourceName', name, 'aliases', '[]'::jsonb,
      'boundaryDigest', encode(sha256(wkb), 'hex')), wkb FROM fixtures`.execute(database);
      await sql`ANALYZE public.region`.execute(database);
      expect((await repository.readNeighboringCities(origin)).map((region) => region.id)).toEqual([neighbor]);
      if (neighborQuery === undefined) throw new Error("Expected an executed neighboring-cities query");
      const plan = await database.executeQuery(CompiledQuery.raw(
        `EXPLAIN (ANALYZE, BUFFERS) ${neighborQuery.sql}`,
        [...neighborQuery.parameters],
      ));
      expect(JSON.stringify(plan.rows)).toContain("region_city_boundary_gist_index");
    }
    finally
    {
      await database.destroy();
      await runtimeDatabase.destroy();
      await environment.stop();
    }
  },
  300000,
);
