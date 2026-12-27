import type pg from "pg";

const batchSize = 2000;
/** A parent is copied before its children, because a region references its parent. */
const kindsInOrder = ["COUNTRY", "STATE", "CITY", "NEIGHBORHOOD"] as const;

interface SchemaRow
{
  readonly schema: string | null;
}

interface RegionIdRow
{
  readonly id: string;
}

interface SourceRegionRow
{
  readonly id: string;
  readonly parent_id: string | null;
  readonly kind: string;
  readonly name: string;
  readonly municipality_code: string | null;
  readonly country_code: string | null;
  readonly overture: unknown;
  readonly overture_boundary_wkb: Uint8Array | null;
  readonly created_at: Date;
  readonly deleted_at: Date | null;
}

interface SourceReleaseRow
{
  readonly release: string;
  readonly producer_version: number;
  readonly completed_at: Date;
  readonly record_count: string | null;
  readonly result_digest: string | null;
  readonly source_refusals: unknown;
}

export interface RegionCopyResult
{
  readonly regions: number;
  readonly releases: number;
}

/**
 * Copies the regions with their ids, and the releases of Divisions they came from, from a database that has them in
 * the shape of the previous catalog. It can run again: what is already there is updated, and what is new is added.
 */
export async function copyRegions(
  source: pg.Pool,
  target: pg.Pool,
  signal?: AbortSignal,
): Promise<RegionCopyResult>
{
  const schema = (await target.query<SchemaRow>("SELECT current_schema() AS schema")).rows[0]?.schema;
  if (schema === undefined || schema === null || schema === "public")
  {
    throw new Error("The copy target must be the service login, whose search_path names the service schema");
  }
  let regions = 0;
  for (const kind of kindsInOrder)
  {
    let after = "00000000-0000-0000-0000-000000000000";
    for (;;)
    {
      signal?.throwIfAborted();
      const batch = await source.query<RegionIdRow>(
        `SELECT id FROM public.region WHERE kind = $1 AND id > $2 ORDER BY id LIMIT $3`,
        [kind, after, batchSize],
      );
      const last = batch.rows.at(-1);
      if (last === undefined) break;
      const ids = batch.rows.map((row) => row.id);
      const rows = await source.query<SourceRegionRow>(
        `SELECT id, parent_id, kind::text AS kind, name, municipality_code, country_code, overture,
          overture_boundary_wkb, created_at, deleted_at
        FROM public.region WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      await target.query(
        `INSERT INTO region (id, parent_id, kind, name, municipality_code, country_code, overture,
          overture_boundary_wkb, created_at, deleted_at)
        SELECT item.id, item.parent_id, item.kind::region_kind, item.name, item.municipality_code,
          item.country_code, item.overture, decode(item.boundary, 'hex'), item.created_at, item.deleted_at
        FROM jsonb_to_recordset($1::jsonb) AS item(id uuid, parent_id uuid, kind text, name text,
          municipality_code text, country_code text, overture jsonb, boundary text,
          created_at timestamptz, deleted_at timestamptz)
        ON CONFLICT (id) DO UPDATE SET parent_id = EXCLUDED.parent_id, kind = EXCLUDED.kind,
          name = EXCLUDED.name, municipality_code = EXCLUDED.municipality_code,
          country_code = EXCLUDED.country_code, overture = EXCLUDED.overture,
          overture_boundary_wkb = EXCLUDED.overture_boundary_wkb, deleted_at = EXCLUDED.deleted_at`,
        [JSON.stringify(rows.rows.map((row) => ({
          ...row,
          boundary: row.overture_boundary_wkb === null
            ? null
            : Buffer.from(row.overture_boundary_wkb).toString("hex"),
          overture_boundary_wkb: undefined,
        })))],
      );
      regions += rows.rows.length;
      after = last.id;
    }
  }
  const releases = await source.query<SourceReleaseRow>(
    `SELECT input_fingerprint AS release, producer_version, completed_at, record_count, result_digest,
      source_refusals
    FROM ingestion.pipeline_completion
    WHERE region_id IS NULL AND pipeline_name = 'overture-divisions'`,
  );
  for (const row of releases.rows)
  {
    await target.query(
      `INSERT INTO overture_divisions_publication
        (release, producer_version, completed_at, record_count, result_digest, source_refusals)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (release) DO NOTHING`,
      [
        row.release,
        row.producer_version,
        row.completed_at,
        row.record_count ?? 0,
        row.result_digest ?? "copied",
        JSON.stringify(row.source_refusals),
      ],
    );
  }
  return { regions, releases: releases.rows.length };
}
