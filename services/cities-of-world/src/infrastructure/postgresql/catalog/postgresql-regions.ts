import { type Kysely, type Selectable, sql } from "kysely";
import { createHash } from "node:crypto";
import { Region } from "../../../domain/entities/catalog/region.ts";
import {
  type IRegionRepository,
  type RegionBoundary,
  type RegionBoundaryRevision,
  RegionBoundaryRevisionSchema,
  RegionBoundsSchema,
  type RegionCityCandidate,
  type RegionCityMatch,
  type RegionCityQuery,
  RegionCityQuerySchema,
  type RegionPoint,
  RegionPointSchema,
} from "../../../domain/repositories/catalog/i-region-repository.ts";
import type { DB } from "../generated/database.ts";
import {
  BrazilianCountryNames,
  brazilianSubdivisionNames,
  normalizeRegionName,
} from "./brazilian-region-names.ts";
import { findCityRegion, searchCityRegions } from "./postgresql-city-lookup.ts";
import { normalizedRegionColumn } from "./postgresql-region-name.ts";

export interface OvertureCityReference
{
  readonly divisionId: string;
  readonly name: string;
  readonly country: OvertureParentReference;
  readonly subdivision: OvertureParentReference | null;
  readonly aliases: readonly string[];
  readonly municipalityCodes?: readonly string[];
}

export interface OvertureParentReference
{
  readonly divisionId: string;
  readonly name: string;
  readonly code: string | null;
}

interface ResolvedOvertureCity
{
  readonly division_id: string;
  readonly parent_id: string;
  readonly name: string;
  readonly municipality_codes: readonly string[];
  readonly overture: NonNullable<Region["overture"]>;
}

export interface OvertureBindingConflict
{
  readonly reference: string;
  readonly detail: string;
}

const overtureCityBatchSize = 5000;

export interface OvertureLandAreaReference
{
  readonly divisionId: string;
  readonly wkb: Uint8Array | null;
}

export interface OvertureRegionLoadResult
{
  readonly loaded: number;
  readonly conflicts: readonly OvertureBindingConflict[];
}

export interface OvertureRegionPublication
{
  readonly release: string;
  readonly bridgeDigest: string;
  readonly signal?: AbortSignal;
}

interface OvertureReleaseRecord
{
  readonly release: string;
}

interface OvertureLoadCount
{
  readonly loaded: number;
}

export type OvertureBoundaryRevision = RegionBoundaryRevision;

export interface RegionOvertureBoundary extends OvertureBoundaryRevision
{
  readonly wkb: Uint8Array;
}

/** Serialize catalog publication. */
export const REGION_RECONCILIATION_LOCK = "cities-of-world:regions";
const overtureReloadLock = "cities-of-world:overture-divisions-reload";

interface RegionBoundsRow
{
  readonly revision: unknown;
  readonly bbox: unknown;
}

interface RegionPointClassificationRow
{
  readonly result: boolean[];
}

type RegionRow = Omit<Selectable<DB["region"]>, "overtureBoundaryWkb">;

function hydrateRegion(row: RegionRow): Region
{
  return new Region({
    ...row,
    createdAt: new Date(row.createdAt).toISOString(),
    deletedAt: row.deletedAt === null ? null : new Date(row.deletedAt).toISOString(),
  });
}

function regionBoundarySql(regionId: string, revision?: RegionBoundaryRevision)
{
  const matchesRevision = revision === undefined
    ? sql``
    : sql`AND city.overture->>'divisionId' = ${revision.divisionId}
    AND city.overture->>'release' = ${revision.release} AND city.overture->>'boundaryDigest' = ${revision.boundaryDigest}`;
  return sql`WITH boundary AS MATERIALIZED (
    SELECT city.id, city.parent_id, public.ST_GeomFromWKB(city.overture_boundary_wkb, 4326) AS geometry,
      jsonb_build_object('divisionId', city.overture->>'divisionId', 'release', city.overture->>'release',
        'boundaryDigest', city.overture->>'boundaryDigest') AS revision
    FROM public.region city
    WHERE city.id = ${Region.schema.shape.id.parse(regionId)}::uuid AND city.kind = 'CITY'
      AND city.deleted_at IS NULL AND city.overture_boundary_wkb IS NOT NULL
      ${matchesRevision}
  ), valid_boundary AS MATERIALIZED (
    SELECT id, parent_id, geometry, revision FROM boundary
    WHERE public.ST_GeometryType(geometry) IN ('ST_Polygon', 'ST_MultiPolygon')
      AND NOT public.ST_IsEmpty(geometry) AND public.ST_IsValid(geometry)
  )`;
}

export class PostgreSqlRegions implements IRegionRepository
{
  constructor(private readonly database: Kysely<DB>)
  {}

  findCity(query: RegionCityQuery): Promise<RegionCityMatch>
  {
    return findCityRegion(this.database, RegionCityQuerySchema.parse(query));
  }

  searchCities(query: RegionCityQuery): Promise<readonly RegionCityCandidate[]>
  {
    return searchCityRegions(this.database, RegionCityQuerySchema.parse(query));
  }

  async read(id: string): Promise<Region | null>
  {
    return (await this.readMany([id]))[0] ?? null;
  }

  async readMany(ids: readonly string[]): Promise<readonly Region[]>
  {
    if (ids.length === 0) return [];
    const rows = await this.database.selectFrom("region")
      .select([
        "id",
        "name",
        "kind",
        "parentId",
        "municipalityCode",
        "countryCode",
        "overture",
        "createdAt",
        "deletedAt",
      ])
      .where("id", "in", ids.map((id) => Region.schema.shape.id.parse(id))).execute();
    return rows.map(hydrateRegion);
  }

  async readOvertureBoundary(
    id: string,
    expected?: OvertureBoundaryRevision,
  ): Promise<RegionOvertureBoundary | null>
  {
    const row = await this.database.selectFrom("region").select(["overture", "overtureBoundaryWkb"])
      .where("id", "=", id).where("kind", "=", "CITY").where("deletedAt", "is", null).executeTakeFirst();
    if (!row?.overtureBoundaryWkb) return null;
    const metadata = Region.schema.shape.overture.parse(row.overture);
    if (metadata === null) return null;
    const { divisionId, release, boundaryDigest } = metadata;
    if (
      boundaryDigest === null
      || createHash("sha256").update(row.overtureBoundaryWkb).digest("hex") !== boundaryDigest
      || (expected !== undefined && (expected.divisionId !== divisionId || expected.release !== release
        || expected.boundaryDigest !== boundaryDigest))
    ) return null;
    return { divisionId, release, boundaryDigest, wkb: row.overtureBoundaryWkb };
  }

  async readRegionBoundary(regionId: string): Promise<RegionBoundary | null>
  {
    const result = await sql<RegionBoundsRow>`${regionBoundarySql(regionId)}
      SELECT revision, ARRAY[public.ST_XMin(geometry), public.ST_YMin(geometry),
        public.ST_XMax(geometry), public.ST_YMax(geometry)] AS bbox
      FROM valid_boundary`.execute(this.database);
    const row = result.rows[0];
    return row === undefined ? null : {
      revision: RegionBoundaryRevisionSchema.parse(row.revision),
      bbox: RegionBoundsSchema.parse(row.bbox),
    };
  }

  async classifyRegionPoints(
    regionId: string,
    revision: RegionBoundaryRevision,
    points: readonly RegionPoint[],
  ): Promise<readonly boolean[] | null>
  {
    const batch = JSON.stringify(RegionPointSchema.array().parse(points));
    const result = await sql<RegionPointClassificationRow>`
      ${regionBoundarySql(regionId, RegionBoundaryRevisionSchema.parse(revision))}, polygons AS MATERIALIZED (
        SELECT part.geom, public.ST_ExteriorRing(part.geom) AS exterior
        FROM valid_boundary CROSS JOIN LATERAL public.ST_Dump(geometry) part
      ), inputs AS (
        SELECT ordinality, public.ST_SetSRID(public.ST_MakePoint(
          (value->>0)::float8, (value->>1)::float8), 4326) AS point
        FROM jsonb_array_elements(${batch}::jsonb) WITH ORDINALITY
      )
      SELECT ARRAY(
        SELECT EXISTS (
          SELECT 1 FROM polygons polygon WHERE public.ST_Contains(polygon.geom, input.point)
            OR public.ST_Intersects(polygon.exterior, input.point)
        ) FROM inputs input ORDER BY input.ordinality
      ) AS result FROM valid_boundary`.execute(this.database);
    return result.rows[0]?.result ?? null;
  }

  async readNeighboringCities(regionId: string): Promise<readonly Region[]>
  {
    const result = await sql<RegionRow>`${regionBoundarySql(regionId)}, origins AS (
      SELECT boundary.id, boundary.geometry,
        CASE WHEN parent.kind = 'COUNTRY' THEN parent.id ELSE country.id END AS country_id
      FROM valid_boundary boundary
      JOIN public.region parent ON parent.id = boundary.parent_id
      LEFT JOIN public.region country ON country.id = parent.parent_id
        AND parent.kind = 'STATE' AND country.kind = 'COUNTRY'
    ), nearby_cities AS MATERIALIZED (
      SELECT city.id, city.name, city.kind, city.parent_id, city.municipality_code,
        city.overture, city.created_at, city.deleted_at,
        public.ST_GeomFromWKB(city.overture_boundary_wkb, 4326) AS geometry,
        origin.geometry AS origin_geometry, origin.country_id
      FROM origins origin
      JOIN public.region city ON city.id <> origin.id AND city.kind = 'CITY'
        AND city.deleted_at IS NULL AND city.overture_boundary_wkb IS NOT NULL
        AND public.ST_GeomFromWKB(city.overture_boundary_wkb, 4326) OPERATOR(public.&&) origin.geometry
    )
    SELECT city.id, city.name, city.kind, city.parent_id AS "parentId",
      city.municipality_code AS "municipalityCode", NULL::text AS "countryCode", city.overture,
      city.created_at AS "createdAt", city.deleted_at AS "deletedAt"
    FROM nearby_cities city
    JOIN public.region parent ON parent.id = city.parent_id
    LEFT JOIN public.region country ON country.id = parent.parent_id
      AND parent.kind = 'STATE' AND country.kind = 'COUNTRY'
    WHERE city.country_id = CASE WHEN parent.kind = 'COUNTRY' THEN parent.id ELSE country.id END
      AND CASE WHEN public.ST_GeometryType(city.geometry) IN ('ST_Polygon', 'ST_MultiPolygon')
        AND public.ST_IsValid(city.geometry)
        THEN public.ST_Relate(city.origin_geometry, city.geometry, 'F***1****')
        ELSE false END
    ORDER BY city.id`.execute(this.database);
    return result.rows.map(hydrateRegion);
  }

  async save(entity: Region): Promise<void>
  {
    const state = entity.toJSON();
    await this.database.insertInto("region").values(state).onConflict((conflict) =>
      conflict.column("id").doUpdateSet({
        name: state.name,
        kind: state.kind,
        parentId: state.parentId,
        municipalityCode: state.municipalityCode,
        ...(state.countryCode === null ? {} : { countryCode: state.countryCode }),
      })
    ).execute();
  }

  async reconcileOvertureCities(
    publication: OvertureRegionPublication,
    references: readonly OvertureCityReference[],
    areaBatches?: AsyncIterable<readonly OvertureLandAreaReference[]>,
  ): Promise<OvertureRegionLoadResult>
  {
    return this.database.transaction().execute(async (transaction) =>
    {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${overtureReloadLock}, 0))`
        .execute(transaction);
      publication.signal?.throwIfAborted();
      const { release, bridgeDigest } = publication;
      if (
        !/^\d{4}-\d{2}-\d{2}\.\d+$/u.test(release) || !/^[a-f0-9]{64}$/u.test(bridgeDigest)
        || references.length === 0
      )
      {
        throw new Error("Invalid Overture Divisions publication");
      }
      const { rows } = await sql<OvertureReleaseRecord>`SELECT release
        FROM public.overture_divisions_publication
        WHERE (split_part(release, '.', 1), split_part(release, '.', 2)::integer)
          >= (split_part(${release}, '.', 1), split_part(${release}, '.', 2)::integer)
        LIMIT 1`.execute(transaction);
      if (rows.length > 0) return { loaded: 0, conflicts: [] };
      await sql`CREATE TEMP TABLE overture_city_load (
        division_id text PRIMARY KEY, parent_id uuid NOT NULL, name text NOT NULL,
        municipality_codes text[] NOT NULL, overture jsonb NOT NULL, boundary_wkb bytea
      ) ON COMMIT DROP`.execute(transaction);
      const parentIds = new Map<string, string>();
      async function resolveParent(
        reference: OvertureParentReference,
        kind: "COUNTRY" | "STATE",
        parentId: string | null,
        aliases: readonly string[],
      ): Promise<string>
      {
        const known = parentIds.get(reference.divisionId);
        if (known !== undefined) return known;
        const names = [...new Set([reference.name, ...aliases].map(normalizeRegionName))];
        const matches = await transaction.selectFrom("region").select("id").where("kind", "=", kind)
          .where("parentId", parentId === null ? "is" : "=", parentId)
          .where(normalizedRegionColumn("name"), "in", names).forShare().execute();
        if (matches.length > 1)
        {
          throw new Error(
            `Ambiguous Division ${reference.divisionId}: ${matches.map((match) => match.id).join(", ")}`,
          );
        }
        const id = matches[0]?.id ?? (await transaction.insertInto("region").values({
          kind,
          name: reference.name,
          parentId,
        }).returning("id").executeTakeFirstOrThrow()).id;
        if (kind === "COUNTRY" && reference.code !== null)
        {
          await transaction.updateTable("region").set({ countryCode: reference.code })
            .where("id", "=", id).where("countryCode", "is distinct from", reference.code).execute();
        }
        parentIds.set(reference.divisionId, id);
        return id;
      }

      for (let offset = 0; offset < references.length; offset += overtureCityBatchSize)
      {
        publication.signal?.throwIfAborted();
        const batch: ResolvedOvertureCity[] = [];
        for (const reference of references.slice(offset, offset + overtureCityBatchSize))
        {
          const brazilian = reference.country.code === "BR";
          const subdivision = reference.subdivision;
          const countryId = await resolveParent(
            reference.country,
            "COUNTRY",
            null,
            brazilian ? BrazilianCountryNames : [],
          );
          const subdivisionAliases = brazilian && subdivision?.code
            ? brazilianSubdivisionNames(normalizeRegionName(subdivision.code.replace(/^BR-/u, ""))) ?? []
            : [];
          const parentId = subdivision === null
            ? countryId
            : await resolveParent(subdivision, "STATE", countryId, subdivisionAliases);
          const municipalityCodes = [...new Set(reference.municipalityCodes ?? [])].sort();
          if (
            municipalityCodes.length > 0
            && (!brazilian || subdivision === null
              || municipalityCodes.some((code) => !/^\d{7}$/u.test(code)))
          )
          {
            throw new Error(`Invalid verified municipality code for Division ${reference.divisionId}`);
          }
          const overture = Region.schema.shape.overture.parse({
            divisionId: reference.divisionId,
            release,
            sourceName: reference.name,
            aliases: [...new Set(reference.aliases)],
            boundaryDigest: null,
          });
          if (overture === null) throw new Error("Division metadata is required");
          batch.push({
            division_id: reference.divisionId,
            parent_id: parentId,
            name: reference.name,
            municipality_codes: municipalityCodes,
            overture,
          });
        }
        await sql`INSERT INTO pg_temp.overture_city_load (division_id, parent_id, name, municipality_codes, overture)
          SELECT reference.division_id, reference.parent_id, reference.name, reference.municipality_codes, reference.overture
          FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
            AS reference(division_id text, parent_id uuid, name text, municipality_codes text[], overture jsonb)`
          .execute(transaction);
      }
      await sql`ANALYZE pg_temp.overture_city_load`.execute(transaction);
      await sql`CREATE TEMP TABLE overture_municipality_claims ON COMMIT DROP AS
        SELECT source.division_id, claim.municipality_code
        FROM pg_temp.overture_city_load source
        CROSS JOIN LATERAL unnest(source.municipality_codes) AS claim(municipality_code)
        WHERE cardinality(source.municipality_codes) > 0`.execute(transaction);
      await sql`ANALYZE pg_temp.overture_municipality_claims`.execute(transaction);
      await sql`CREATE TEMP TABLE overture_city_candidates ON COMMIT DROP AS
        SELECT source.division_id, city.id AS region_id FROM pg_temp.overture_city_load source
          JOIN public.region city ON city.overture->>'divisionId' = source.division_id
        UNION
        SELECT claim.division_id, city.id AS region_id FROM pg_temp.overture_municipality_claims claim
          JOIN public.region city ON city.kind = 'CITY' AND city.municipality_code = claim.municipality_code
        `.execute(transaction);
      await sql`CREATE TEMP TABLE overture_city_conflicts ON COMMIT DROP AS
        SELECT source.division_id FROM pg_temp.overture_city_load source
          WHERE cardinality(source.municipality_codes) > 1
        UNION
        SELECT candidate.division_id FROM pg_temp.overture_city_candidates candidate
          GROUP BY candidate.division_id HAVING count(*) > 1
        UNION
        SELECT claim.division_id FROM pg_temp.overture_municipality_claims claim
          JOIN (SELECT municipality_code FROM pg_temp.overture_municipality_claims
            GROUP BY municipality_code HAVING count(*) > 1) claimed USING (municipality_code)
        UNION
        SELECT candidate.division_id FROM pg_temp.overture_city_candidates candidate
          JOIN (SELECT region_id FROM pg_temp.overture_city_candidates GROUP BY region_id HAVING count(*) > 1)
            overloaded ON overloaded.region_id = candidate.region_id
        UNION
        SELECT candidate.division_id FROM pg_temp.overture_city_candidates candidate
          JOIN pg_temp.overture_city_load source USING (division_id)
          JOIN public.region city ON city.id = candidate.region_id
          WHERE city.kind <> 'CITY' OR (source.municipality_codes[1] IS NOT NULL AND (
            city.parent_id IS DISTINCT FROM source.parent_id
            OR (city.municipality_code IS NOT NULL AND city.municipality_code <> source.municipality_codes[1])
          ))
        `.execute(transaction);
      const { rows: bindingConflicts } = await sql<OvertureBindingConflict>`
        SELECT conflict.division_id AS reference,
          CASE WHEN cardinality(source.municipality_codes) > 1
            THEN 'Multiple verified municipality codes (' || array_to_string(source.municipality_codes, ', ') || ')'
            ELSE COALESCE(string_agg(candidate.region_id::text, ', ' ORDER BY candidate.region_id),
              'Municipality code claimed by multiple Divisions')
          END AS detail
        FROM pg_temp.overture_city_conflicts conflict
        JOIN pg_temp.overture_city_load source USING (division_id)
        LEFT JOIN pg_temp.overture_city_candidates candidate USING (division_id)
        GROUP BY conflict.division_id, source.municipality_codes ORDER BY conflict.division_id`.execute(
        transaction,
      );
      await sql`CREATE TEMP TABLE overture_land_area (division_id text NOT NULL, wkb bytea) ON COMMIT DROP`
        .execute(transaction);
      for await (const batch of areaBatches ?? [])
      {
        publication.signal?.throwIfAborted();
        const rows = batch.map((area) => ({
          divisionId: area.divisionId,
          wkb: area.wkb === null ? null : Buffer.from(area.wkb).toString("hex"),
        }));
        await sql`INSERT INTO pg_temp.overture_land_area (division_id, wkb)
          SELECT item."divisionId", decode(item.wkb, 'hex')
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS item("divisionId" text, wkb text)
          JOIN pg_temp.overture_city_load source ON source.division_id = item."divisionId"`.execute(
          transaction,
        );
      }
      await sql`UPDATE pg_temp.overture_city_load source
        SET boundary_wkb = area.wkb, overture = source.overture || jsonb_build_object('boundaryDigest', encode(sha256(area.wkb), 'hex'))
        FROM pg_temp.overture_land_area area
        JOIN (SELECT division_id FROM pg_temp.overture_land_area GROUP BY division_id HAVING count(*) = 1) unique_area
          ON unique_area.division_id = area.division_id
        WHERE source.division_id = area.division_id AND public.is_valid_region_boundary(area.wkb)`
        .execute(transaction);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${REGION_RECONCILIATION_LOCK}, 0))`
        .execute(transaction);
      publication.signal?.throwIfAborted();
      const conflicts = bindingConflicts;
      await sql`UPDATE public.region city
        SET name = source.name, parent_id = source.parent_id, deleted_at = NULL,
          municipality_code = source.municipality_codes[1],
          overture = source.overture, overture_boundary_wkb = source.boundary_wkb
        FROM pg_temp.overture_city_load source JOIN pg_temp.overture_city_candidates candidate USING (division_id)
        WHERE city.id = candidate.region_id AND NOT EXISTS (
          SELECT 1 FROM pg_temp.overture_city_conflicts conflict WHERE conflict.division_id = source.division_id
        ) AND (
          city.deleted_at IS NOT NULL OR city.name IS DISTINCT FROM source.name
          OR city.parent_id IS DISTINCT FROM source.parent_id
          OR city.municipality_code IS DISTINCT FROM source.municipality_codes[1]
          -- A newer release alone does not rewrite a Division: its row keeps the release its content last changed in, and
          -- pipeline_completion records the release loaded.
          OR (city.overture - 'release') IS DISTINCT FROM (source.overture - 'release')
          OR city.overture_boundary_wkb IS DISTINCT FROM source.boundary_wkb
        )`.execute(transaction);
      await sql`INSERT INTO public.region (kind, name, parent_id, municipality_code, overture, overture_boundary_wkb)
        SELECT 'CITY', source.name, source.parent_id, source.municipality_codes[1], source.overture, source.boundary_wkb
        FROM pg_temp.overture_city_load source
        WHERE NOT EXISTS (SELECT 1 FROM pg_temp.overture_city_candidates candidate WHERE candidate.division_id = source.division_id)
          AND NOT EXISTS (SELECT 1 FROM pg_temp.overture_city_conflicts conflict WHERE conflict.division_id = source.division_id)`
        .execute(transaction);
      await sql`UPDATE public.region city SET deleted_at = transaction_timestamp()
        WHERE city.overture IS NOT NULL AND city.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM pg_temp.overture_city_load source WHERE source.division_id = city.overture->>'divisionId')
          AND NOT EXISTS (
            SELECT 1 FROM pg_temp.overture_city_candidates candidate JOIN pg_temp.overture_city_conflicts conflict USING (division_id)
            WHERE candidate.region_id = city.id
          )`.execute(transaction);
      const { rows: counts } = await sql<OvertureLoadCount>`SELECT count(*)::integer AS loaded
        FROM pg_temp.overture_city_load source
        WHERE NOT EXISTS (SELECT 1 FROM pg_temp.overture_city_conflicts conflict WHERE conflict.division_id = source.division_id)`
        .execute(transaction);
      const loaded = counts[0]?.loaded ?? 0;
      await sql`INSERT INTO public.overture_divisions_publication
        (release, producer_version, record_count, result_digest, source_refusals)
        VALUES (${release}, 1, ${loaded}, ${bridgeDigest}, ${JSON.stringify(conflicts)}::jsonb)`.execute(
        transaction,
      );
      publication.signal?.throwIfAborted();
      return { loaded, conflicts };
    });
  }

  async readOvertureRelease(): Promise<string | null>
  {
    const { rows } = await sql<OvertureReleaseRecord>`SELECT release
      FROM public.overture_divisions_publication
      ORDER BY split_part(release, '.', 1) DESC, split_part(release, '.', 2)::integer DESC
      LIMIT 1`.execute(this.database);
    return rows[0]?.release ?? null;
  }
}
