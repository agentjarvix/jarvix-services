import { type Kysely, type RawBuilder, sql } from "kysely";
import { Region, type RegionKind } from "../../../domain/entities/catalog/region.ts";
import type {
  CityBoundaryView,
  CityPointsQuery,
  CityPointsResult,
  ICityBatches,
  RegionView,
} from "../../../domain/repositories/catalog/i-city-batches.ts";
import {
  RegionBoundaryRevisionSchema,
  RegionBoundsSchema,
  RegionPointSchema,
} from "../../../domain/repositories/catalog/i-region-repository.ts";
import type { DB } from "../generated/database.ts";

interface RegionViewRow
{
  readonly id: string;
  readonly name: string;
  readonly kind: RegionKind;
  readonly municipalityCode: string | null;
  readonly countryCode: string | null;
  readonly deleted: boolean;
  readonly boundaryDigest: string | null;
}

interface BoundaryRow
{
  readonly id: string;
  readonly revision: unknown;
  readonly bbox: unknown;
  readonly wkb: Uint8Array;
}

interface ClassificationRow
{
  readonly regionId: string;
  readonly inside: boolean[] | null;
}

/** Cities whose boundary is a valid polygon, with the revision it was loaded as. */
function validBoundariesSql(requested: RawBuilder<unknown>)
{
  return sql`boundary AS MATERIALIZED (
    SELECT city.id, city.overture_boundary_wkb AS wkb, city.overture AS overture,
      public.ST_GeomFromWKB(city.overture_boundary_wkb, 4326) AS geometry
    FROM ${requested} city_request JOIN public.region city ON city.id = city_request.id
    WHERE city.kind = 'CITY' AND city.deleted_at IS NULL AND city.overture_boundary_wkb IS NOT NULL
  ), valid_boundary AS MATERIALIZED (
    SELECT id, wkb, overture, geometry FROM boundary
    WHERE public.ST_GeometryType(geometry) IN ('ST_Polygon', 'ST_MultiPolygon')
      AND NOT public.ST_IsEmpty(geometry) AND public.ST_IsValid(geometry)
  )`;
}

function requestedIds(ids: readonly string[])
{
  const batch = JSON.stringify(ids.map((id) => Region.schema.shape.id.parse(id)));
  return sql`(SELECT value::uuid AS id FROM jsonb_array_elements_text(${batch}::jsonb))`;
}

export class PostgreSqlCityBatches implements ICityBatches
{
  constructor(private readonly database: Kysely<DB>)
  {}

  async readRegions(ids: readonly string[]): Promise<readonly RegionView[]>
  {
    if (ids.length === 0) return [];
    // The hierarchy is at most four levels, and the union stops at a cycle a bad parent link would make.
    const result = await sql<RegionViewRow>`WITH RECURSIVE requested AS (
        SELECT region.id, region.parent_id, region.kind, region.country_code FROM public.region region
        JOIN ${requestedIds(ids)} region_request ON region_request.id = region.id
      ), ancestry AS (
        SELECT id AS origin, id, parent_id, kind, country_code FROM requested
        UNION
        SELECT ancestry.origin, parent.id, parent.parent_id, parent.kind, parent.country_code
        FROM ancestry JOIN public.region parent ON parent.id = ancestry.parent_id
      )
      SELECT region.id, region.name, region.kind, region.municipality_code AS "municipalityCode",
        (SELECT ancestor.country_code FROM ancestry ancestor
          WHERE ancestor.origin = region.id AND ancestor.kind = 'COUNTRY' LIMIT 1) AS "countryCode",
        region.deleted_at IS NOT NULL AS deleted, region.overture->>'boundaryDigest' AS "boundaryDigest"
      FROM public.region region JOIN requested ON requested.id = region.id`.execute(this.database);
    return result.rows;
  }

  async readBoundaries(regionIds: readonly string[]): Promise<readonly CityBoundaryView[]>
  {
    if (regionIds.length === 0) return [];
    const result = await sql<BoundaryRow>`WITH ${validBoundariesSql(requestedIds(regionIds))}
      SELECT id, wkb, jsonb_build_object('divisionId', overture->>'divisionId', 'release', overture->>'release',
        'boundaryDigest', overture->>'boundaryDigest') AS revision,
        ARRAY[public.ST_XMin(geometry), public.ST_YMin(geometry),
          public.ST_XMax(geometry), public.ST_YMax(geometry)] AS bbox
      FROM valid_boundary`.execute(this.database);
    return result.rows.map((row) => ({
      regionId: row.id,
      revision: RegionBoundaryRevisionSchema.parse(row.revision),
      bbox: RegionBoundsSchema.parse(row.bbox),
      wkb: row.wkb,
    }));
  }

  async classifyPoints(queries: readonly CityPointsQuery[]): Promise<readonly CityPointsResult[]>
  {
    if (queries.length === 0) return [];
    const batch = JSON.stringify(queries.map((query) => ({
      regionId: Region.schema.shape.id.parse(query.regionId),
      revision: RegionBoundaryRevisionSchema.parse(query.revision),
      points: RegionPointSchema.array().parse(query.points),
    })));
    // A query only sees the boundary of its own revision; any other leaves it unclassified (NULL).
    const result = await sql<ClassificationRow>`WITH queries AS MATERIALIZED (
        SELECT ordinality AS position, (value->>'regionId')::uuid AS id, value->'revision' AS revision,
          value->'points' AS points
        FROM jsonb_array_elements(${batch}::jsonb) WITH ORDINALITY
      ), ${validBoundariesSql(sql`(SELECT DISTINCT id FROM queries)`)}, polygons AS MATERIALIZED (
        SELECT boundary.id, boundary.overture, part.geom, public.ST_ExteriorRing(part.geom) AS exterior
        FROM valid_boundary boundary CROSS JOIN LATERAL public.ST_Dump(boundary.geometry) part
      )
      SELECT query.id AS "regionId", CASE WHEN current.id IS NULL THEN NULL ELSE ARRAY(
        SELECT EXISTS (
          SELECT 1 FROM polygons polygon
          WHERE polygon.id = query.id AND (public.ST_Contains(polygon.geom, input.point)
            OR public.ST_Intersects(polygon.exterior, input.point))
        ) FROM (
          SELECT ordinality AS place, public.ST_SetSRID(public.ST_MakePoint(
            (value->>0)::float8, (value->>1)::float8), 4326) AS point
          FROM jsonb_array_elements(query.points) WITH ORDINALITY
        ) input ORDER BY input.place
      ) END AS inside
      FROM queries query LEFT JOIN valid_boundary current ON current.id = query.id
        AND current.overture->>'divisionId' = query.revision->>'divisionId'
        AND current.overture->>'release' = query.revision->>'release'
        AND current.overture->>'boundaryDigest' = query.revision->>'boundaryDigest'
      ORDER BY query.position`.execute(this.database);
    return result.rows;
  }
}
