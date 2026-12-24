import pg from "pg";

interface CopiedRow
{
  readonly id: string;
  readonly name: string;
  readonly parent_id: string | null;
}

import { expect, it } from "vitest";
import {
  startDatabaseEnvironment,
  startEmptyDatabase,
} from "../persistence/postgresql/support/database-environment.ts";
import { copyRegions } from "../src/infrastructure/postgresql/catalog/copy-regions.ts";

it(
  "copies the regions with their ids and the loaded releases, and a second run adds only what is new",
  async () =>
  {
    const environment = await startDatabaseEnvironment();
    const origin = await startEmptyDatabase();
    const source = new pg.Pool({ connectionString: origin.url });
    const target = new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") });
    try
    {
      await source.query(`
      CREATE TYPE public.region_kind AS ENUM ('COUNTRY', 'STATE', 'CITY', 'NEIGHBORHOOD');
      CREATE TABLE public.region (id uuid PRIMARY KEY, parent_id uuid, kind public.region_kind NOT NULL,
        name text NOT NULL, municipality_code text, country_code text, overture jsonb,
        overture_boundary_wkb bytea, created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
      CREATE SCHEMA ingestion;
      CREATE TABLE ingestion.pipeline_completion (region_id uuid, pipeline_name text NOT NULL,
        input_fingerprint text NOT NULL, producer_version integer NOT NULL,
        completed_at timestamptz NOT NULL DEFAULT now(), record_count bigint, result_digest text,
        source_refusals jsonb NOT NULL DEFAULT '[]');
      INSERT INTO public.region (id, parent_id, kind, name, country_code) VALUES
        ('01900000-0000-7000-8000-000000000003', '01900000-0000-7000-8000-000000000002', 'CITY', 'Foz', NULL),
        ('01900000-0000-7000-8000-000000000001', NULL, 'COUNTRY', 'Brasil', 'BR'),
        ('01900000-0000-7000-8000-000000000002', '01900000-0000-7000-8000-000000000001', 'STATE', 'Paraná', NULL);
      INSERT INTO ingestion.pipeline_completion (region_id, pipeline_name, input_fingerprint, producer_version,
        record_count, result_digest) VALUES
        (NULL, 'overture-divisions', '2026-11-18.0', 1, 3, 'digest'),
        ('01900000-0000-7000-8000-000000000003', 'overture-import', 'other', 1, 1, 'other')`);
      expect(await copyRegions(source, target)).toEqual({ regions: 3, releases: 1 });
      await source.query(`INSERT INTO public.region (id, parent_id, kind, name) VALUES
      ('01900000-0000-7000-8000-000000000004', '01900000-0000-7000-8000-000000000002', 'CITY', 'Londrina')`);
      await source.query(`UPDATE public.region SET name = 'Foz do Iguaçu' WHERE name = 'Foz'`);
      expect(await copyRegions(source, target)).toEqual({ regions: 4, releases: 1 });
      const copied = await target.query<CopiedRow>(
        "SELECT id, name, parent_id FROM public.region ORDER BY id",
      );
      expect(copied.rows.map((row) => [row.id.slice(-1), row.name, row.parent_id?.slice(-1) ?? null]))
        .toEqual([
          ["1", "Brasil", null],
          ["2", "Paraná", "1"],
          ["3", "Foz do Iguaçu", "2"],
          ["4", "Londrina", "2"],
        ]);
      const releases = await target.query("SELECT release FROM public.overture_divisions_publication");
      expect(releases.rows).toEqual([{ release: "2026-11-18.0" }]);
    }
    finally
    {
      await Promise.all([source.end(), target.end()]);
      await origin.stop();
      await environment.stop();
    }
  },
  120000,
);
