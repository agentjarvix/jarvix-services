import { CamelCasePlugin, Kysely, PostgresDialect, sql } from "kysely";
import { createHash } from "node:crypto";
import pg from "pg";
import { expect, it } from "vitest";
import { startDatabaseEnvironment } from "../persistence/postgresql/support/database-environment.ts";
import {
  type OvertureCityReference,
  type OvertureLandAreaReference,
  PostgreSqlRegions,
} from "../src/infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";

interface BoundaryFixtures
{
  readonly selfIntersection: Buffer;
  readonly point: Buffer;
  readonly emptyPolygon: Buffer;
  readonly multiPolygon: Buffer;
}

it(
  "publishes Overture city revisions while preserving verified identities and existing references",
  async () =>
  {
    const environment = await startDatabaseEnvironment();
    const database = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") }),
      }),
      plugins: [new CamelCasePlugin()],
    });
    try
    {
      const brazil = await database.insertInto("region").values({ kind: "COUNTRY", name: "Brasil" })
        .returningAll().executeTakeFirstOrThrow();
      const state = await database.insertInto("region").values({
        kind: "STATE",
        name: "Paraná",
        parentId: brazil.id,
      })
        .returningAll().executeTakeFirstOrThrow();
      const city = await database.insertInto("region").values({
        kind: "CITY",
        name: "Legacy name",
        parentId: state.id,
        municipalityCode: "4108304",
      }).returningAll().executeTakeFirstOrThrow();
      const release = "2026-10-21.0";
      const foz: OvertureCityReference = {
        divisionId: "foz",
        name: "Foz do Iguaçu",
        aliases: ["Foz"],
        country: { divisionId: "br", name: "Brasil", code: "BR" },
        subdivision: { divisionId: "br-pr", name: "Paraná", code: "BR-PR" },
        municipalityCodes: ["4108304"],
      };
      const international: OvertureCityReference = {
        divisionId: "springfield-us",
        name: "Springfield",
        aliases: ["Historic Springfield"],
        country: { divisionId: "us", name: "United States", code: "US" },
        subdivision: null,
      };
      const uncoded: OvertureCityReference = {
        divisionId: "village-br",
        name: "Outra localidade",
        aliases: [],
        country: foz.country,
        subdivision: foz.subdivision,
      };
      const wkb = Buffer.from(
        "0103000000010000000400000000000000000000000000000000000000000000000000f03f0000000000000000000000000000f03f000000000000f03f00000000000000000000000000000000",
        "hex",
      );
      async function* areas(
        input: readonly OvertureLandAreaReference[] = [{ divisionId: foz.divisionId, wkb }],
      ): AsyncGenerator<readonly OvertureLandAreaReference[]>
      {
        yield await Promise.resolve(input);
      }
      const repository = new PostgreSqlRegions(database);
      const references = [foz, international, uncoded];
      const publish = (
        version: string,
        input: readonly OvertureCityReference[],
        land?: AsyncIterable<readonly OvertureLandAreaReference[]>,
      ) =>
        repository.reconcileOvertureCities({ release: version, bridgeDigest: "0".repeat(64) }, input, land);
      expect(await publish(release, references, areas())).toEqual({
        loaded: 3,
        conflicts: [],
      });
      const initial = await database.selectFrom("region").selectAll().where("overture", "is not", null)
        .orderBy("id").execute();
      expect(await repository.read(city.id)).toMatchObject({
        name: foz.name,
        municipalityCode: "4108304",
        overture: { divisionId: "foz", aliases: ["Foz"] },
        deletedAt: null,
      });
      const internationalRegion = initial.find((row) => row.name === international.name);
      if (internationalRegion === undefined) throw new Error("Expected an international Region");
      if (internationalRegion.parentId === null) throw new Error("Expected the international Region country");
      expect((await repository.read(internationalRegion.parentId))?.countryCode).toBe("US");
      expect((await repository.read(brazil.id))?.countryCode).toBe("BR");
      const boundary = await repository.readOvertureBoundary(city.id);
      expect(boundary).toEqual({
        divisionId: "foz",
        release,
        boundaryDigest: createHash("sha256").update(wkb).digest("hex"),
        wkb,
      });
      await expect(repository.readOvertureBoundary(internationalRegion.id)).resolves.toBeNull();
      expect(initial.find((row) => row.name === uncoded.name)?.municipalityCode).toBeNull();
      await publish(release, references, areas());
      expect(
        await database.selectFrom("region").selectAll().where("overture", "is not", null).orderBy("id")
          .execute(),
      )
        .toEqual(initial);

      const { rows: [boundaries] } = await sql<BoundaryFixtures>`SELECT
        public.ST_AsBinary(public.ST_GeomFromText('POLYGON((0 0,2 2,2 0,0 2,0 0))')) AS "selfIntersection",
        public.ST_AsBinary(public.ST_GeomFromText('POINT(0 0)')) AS "point",
        public.ST_AsBinary(public.ST_GeomFromText('POLYGON EMPTY')) AS "emptyPolygon",
        public.ST_AsBinary(public.ST_GeomFromText('MULTIPOLYGON(((0 0,1 0,1 1,0 0)))')) AS "multiPolygon"`
        .execute(database);
      if (boundaries === undefined) throw new Error("Expected PostGIS boundary fixtures");
      const replacement = { ...foz, divisionId: "foz-replacement" };
      const invalid = await publish(
        "2026-11-18.0",
        [replacement],
        areas([
          { divisionId: replacement.divisionId, wkb: boundaries.selfIntersection },
        ]),
      );
      expect(invalid).toEqual({ loaded: 1, conflicts: [] });
      expect(await repository.read(city.id)).toMatchObject({
        municipalityCode: "4108304",
        overture: { divisionId: replacement.divisionId, release: "2026-11-18.0", boundaryDigest: null },
        deletedAt: null,
      });
      expect((await repository.read(internationalRegion.id))?.deletedAt).toBeTruthy();
      if (boundary === null) throw new Error("Expected a published boundary");
      await expect(repository.readOvertureBoundary(city.id, boundary)).resolves.toBeNull();
      await expect(repository.readRegionBoundary(city.id)).resolves.toBeNull();

      await publish("2026-11-18.1", [replacement, international]);
      expect((await repository.read(internationalRegion.id))?.deletedAt).toBeNull();
      await publish("2026-11-18.2", [
        replacement,
        { ...international, divisionId: "springfield-unverified-replacement" },
      ]);
      const unverified = await database.selectFrom("region").select("id")
        .where("name", "=", international.name).where("deletedAt", "is", null).executeTakeFirstOrThrow();
      expect(unverified.id).not.toBe(internationalRegion.id);
      expect((await repository.read(internationalRegion.id))?.deletedAt).toBeTruthy();
      const conflictingRegion = initial.find((row) => row.name === uncoded.name);
      if (conflictingRegion === undefined) throw new Error("Expected an uncoded Region");
      await publish("2026-11-18.3", [replacement, uncoded]);
      const result = await publish("2026-11-18.4", [
        { ...uncoded, municipalityCodes: ["4108304"] },
      ]);
      expect(result.conflicts).toHaveLength(1);
      expect(await publish(release, references, areas())).toEqual({ loaded: 0, conflicts: [] });
      expect(await repository.readOvertureRelease()).toBe("2026-11-18.4");
      expect((await repository.read(city.id))?.deletedAt).toBeNull();
      expect((await repository.read(conflictingRegion.id))?.deletedAt).toBeNull();

      const malformed = { ...uncoded, divisionId: "malformed", name: "Malformed boundary" };
      const nonPolygon = { ...uncoded, divisionId: "point", name: "Point boundary" };
      const empty = { ...uncoded, divisionId: "empty", name: "Empty boundary" };
      const ambiguous = { ...uncoded, divisionId: "ambiguous", name: "Ambiguous boundary" };
      const mixedRelease = "2026-11-18.5";
      const mixed = await publish(
        mixedRelease,
        [replacement, malformed, nonPolygon, empty, ambiguous],
        areas([
          { divisionId: replacement.divisionId, wkb: boundaries.multiPolygon },
          { divisionId: malformed.divisionId, wkb: Buffer.from([1, 3, 0]) },
          { divisionId: nonPolygon.divisionId, wkb: boundaries.point },
          { divisionId: empty.divisionId, wkb: boundaries.emptyPolygon },
          { divisionId: ambiguous.divisionId, wkb },
          { divisionId: ambiguous.divisionId, wkb: null },
        ]),
      );
      expect(mixed).toEqual({ loaded: 5, conflicts: [] });
      expect(await repository.readOvertureRelease()).toBe(mixedRelease);
      await expect(repository.readOvertureBoundary(city.id)).resolves.toEqual({
        divisionId: replacement.divisionId,
        release: mixedRelease,
        boundaryDigest: createHash("sha256").update(boundaries.multiPolygon).digest("hex"),
        wkb: boundaries.multiPolygon,
      });
      const unavailable = [malformed, nonPolygon, empty, ambiguous];
      const publishedWithoutBoundaries = await database.selectFrom("region")
        .select(["name", "overtureBoundaryWkb", "overture", "deletedAt"])
        .where("name", "in", unavailable.map((reference) => reference.name)).execute();
      expect(publishedWithoutBoundaries).toHaveLength(unavailable.length);
      for (const published of publishedWithoutBoundaries)
      {
        expect(published).toMatchObject({
          overtureBoundaryWkb: null,
          overture: { release: mixedRelease, boundaryDigest: null },
          deletedAt: null,
        });
      }

      await sql`INSERT INTO public.region (kind, parent_id, name)
      SELECT 'CITY', ${state.id}::uuid, 'Synthetic city ' || generate_series FROM generate_series(1, 10000)`
        .execute(database);
      await sql`ANALYZE public.region`.execute(database);
      const plan = await sql`EXPLAIN SELECT id FROM public.region
      WHERE kind = 'CITY' AND deleted_at IS NULL
        AND (lower(btrim(regexp_replace(normalize(name, NFD), U&'[\\0300-\\036F]', '', 'g'))) = 'springfield'
          OR public.normalized_region_aliases(overture) @> ARRAY['historic springfield']::text[])`.execute(
        database,
      );
      expect(JSON.stringify(plan.rows)).toContain("region_city_normalized_name_parent_index");
      expect(JSON.stringify(plan.rows)).toContain("region_city_normalized_aliases_index");
    }
    finally
    {
      await database.destroy();
      await environment.stop();
    }
  },
  300000,
);

interface BoundaryShapes
{
  readonly square: Buffer;
  readonly larger: Buffer;
}

interface RegionRowVersion
{
  readonly id: string;
  readonly version: string;
}

it(
  "rewrites only the Divisions whose content changed when a newer release reloads them (C-086)",
  async () =>
  {
    const environment = await startDatabaseEnvironment();
    const database = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") }),
      }),
      plugins: [new CamelCasePlugin()],
    });
    try
    {
      const country = { divisionId: "br", name: "Brasil", code: "BR" };
      const subdivision = { divisionId: "br-pr", name: "Paraná", code: "BR-PR" };
      const foz: OvertureCityReference = {
        divisionId: "foz",
        name: "Foz do Iguaçu",
        aliases: ["Foz"],
        country,
        subdivision,
        municipalityCodes: ["4108304"],
      };
      const cascavel: OvertureCityReference = {
        divisionId: "cascavel",
        name: "Cascavel",
        aliases: [],
        country,
        subdivision,
        municipalityCodes: ["4104808"],
      };
      const { rows: [shapes] } = await sql<BoundaryShapes>`SELECT
        public.ST_AsBinary(public.ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 1,0 0))')) AS "square",
        public.ST_AsBinary(public.ST_GeomFromText('POLYGON((0 0,2 0,2 2,0 2,0 0))')) AS "larger"`.execute(
        database,
      );
      if (shapes === undefined) throw new Error("Expected PostGIS boundary fixtures");
      async function* areas(
        input: readonly OvertureLandAreaReference[],
      ): AsyncGenerator<readonly OvertureLandAreaReference[]>
      {
        yield await Promise.resolve(input);
      }
      const repository = new PostgreSqlRegions(database);
      const publish = (
        release: string,
        input: readonly OvertureCityReference[],
        land: readonly OvertureLandAreaReference[],
      ) => repository.reconcileOvertureCities({ release, bridgeDigest: "0".repeat(64) }, input, areas(land));
      const versions = async () =>
        new Map(
          (await sql<RegionRowVersion>`SELECT id::text AS id, xmin::text AS version FROM public.region
            WHERE kind = 'CITY' ORDER BY id`.execute(database)).rows.map((row) => [row.id, row.version]),
        );
      const cityId = async (divisionId: string) =>
        (await database.selectFrom("region").select("id").where(sql`overture->>'divisionId'`, "=", divisionId)
          .executeTakeFirstOrThrow()).id;
      const unchangedLand = [
        { divisionId: foz.divisionId, wkb: shapes.square },
        { divisionId: cascavel.divisionId, wkb: shapes.square },
      ];
      expect(await publish("2026-11-18.0", [foz, cascavel], unchangedLand)).toEqual({
        loaded: 2,
        conflicts: [],
      });
      const fozId = await cityId(foz.divisionId);
      const cascavelId = await cityId(cascavel.divisionId);
      const before = await versions();
      const boundaryBefore = await repository.readRegionBoundary(fozId);
      expect(boundaryBefore?.revision.release).toBe("2026-11-18.0");

      // The same Divisions under a newer release: no city row is written, and each keeps its revision.
      expect(await publish("2026-12-16.0", [foz, cascavel], unchangedLand)).toEqual({
        loaded: 2,
        conflicts: [],
      });
      expect(await versions()).toEqual(before);
      expect((await repository.read(fozId))?.overture?.release).toBe("2026-11-18.0");
      expect(await repository.readRegionBoundary(fozId)).toEqual(boundaryBefore);
      // The newer release is still the one recorded as loaded.
      expect(await repository.readOvertureRelease()).toBe("2026-12-16.0");

      // A changed boundary rewrites only its own row, with the new release.
      expect(
        await publish(
          "2027-01-20.0",
          [foz, cascavel],
          [
            { divisionId: foz.divisionId, wkb: shapes.larger },
            { divisionId: cascavel.divisionId, wkb: shapes.square },
          ],
        ),
      ).toEqual({ loaded: 2, conflicts: [] });
      const afterBoundary = await versions();
      expect(afterBoundary.get(fozId)).not.toBe(before.get(fozId));
      expect(afterBoundary.get(cascavelId)).toBe(before.get(cascavelId));
      expect(await repository.readOvertureBoundary(fozId)).toEqual({
        divisionId: foz.divisionId,
        release: "2027-01-20.0",
        boundaryDigest: createHash("sha256").update(shapes.larger).digest("hex"),
        wkb: shapes.larger,
      });
      expect((await repository.read(cascavelId))?.overture?.release).toBe("2026-11-18.0");

      // A changed name or alias rewrites its row too.
      const renamedLand = [
        { divisionId: foz.divisionId, wkb: shapes.larger },
        { divisionId: cascavel.divisionId, wkb: shapes.square },
      ];
      await publish("2027-02-17.0", [{ ...foz, aliases: ["Foz", "Foz do Iguassu"] }, cascavel], renamedLand);
      const afterAlias = await versions();
      expect(afterAlias.get(fozId)).not.toBe(afterBoundary.get(fozId));
      expect(afterAlias.get(cascavelId)).toBe(before.get(cascavelId));
      expect((await repository.read(fozId))?.overture).toMatchObject({
        release: "2027-02-17.0",
        aliases: ["Foz", "Foz do Iguassu"],
      });
      await publish(
        "2027-03-17.0",
        [{ ...foz, aliases: ["Foz", "Foz do Iguassu"] }, { ...cascavel, name: "Cascavel (PR)" }],
        renamedLand,
      );
      const afterName = await versions();
      expect(afterName.get(cascavelId)).not.toBe(afterAlias.get(cascavelId));
      expect(afterName.get(fozId)).toBe(afterAlias.get(fozId));
      expect(await repository.read(cascavelId)).toMatchObject({
        name: "Cascavel (PR)",
        overture: { release: "2027-03-17.0" },
      });
      expect(await repository.readOvertureRelease()).toBe("2027-03-17.0");
    }
    finally
    {
      await database.destroy();
      await environment.stop();
    }
  },
  300000,
);
