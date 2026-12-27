-- The loads of the Places theme, one run per region: its configuration, whether it is enabled, and the receipt of
-- each completed input. The region ids are cities-of-world's, kept as they are; nothing here reads that service's
-- tables.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'pipeline_control_state'
      AND typnamespace = '${flyway:defaultSchema}'::regnamespace) THEN
    CREATE TYPE ${flyway:defaultSchema}.pipeline_control_state AS ENUM ('ENABLED', 'DRAINING', 'DISABLED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'pipeline_mode'
      AND typnamespace = '${flyway:defaultSchema}'::regnamespace) THEN
    CREATE TYPE ${flyway:defaultSchema}.pipeline_mode AS ENUM ('LIVE', 'BACKFILL', 'RECONCILE');
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.pipeline_configuration (
  region_id uuid NOT NULL,
  pipeline_name text NOT NULL,
  parameters jsonb NOT NULL,
  CONSTRAINT pipeline_configuration_pkey PRIMARY KEY (region_id, pipeline_name),
  CONSTRAINT pipeline_configuration_parameters_check CHECK (jsonb_typeof(parameters) = 'object'),
  CONSTRAINT pipeline_configuration_pipeline_name_check CHECK (pipeline_name ~ '[^[:space:]]')
);

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.pipeline_state (
  region_id uuid NOT NULL,
  pipeline_name text NOT NULL,
  mode ${flyway:defaultSchema}.pipeline_mode NOT NULL,
  state ${flyway:defaultSchema}.pipeline_control_state NOT NULL DEFAULT 'DISABLED',
  settings jsonb NOT NULL,
  CONSTRAINT pipeline_state_pkey PRIMARY KEY (region_id, pipeline_name, mode),
  CONSTRAINT pipeline_state_settings_check CHECK (jsonb_typeof(settings) = 'object'),
  CONSTRAINT pipeline_state_region_id_pipeline_name_fkey FOREIGN KEY (region_id, pipeline_name)
    REFERENCES ${flyway:defaultSchema}.pipeline_configuration (region_id, pipeline_name)
);

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.pipeline_completion (
  region_id uuid NOT NULL,
  pipeline_name text NOT NULL,
  input_fingerprint text NOT NULL,
  producer_version integer NOT NULL,
  completed_at timestamp with time zone NOT NULL DEFAULT now(),
  record_count bigint,
  result_digest text,
  source_refusals jsonb NOT NULL DEFAULT '[]',
  overture_summary jsonb,
  CONSTRAINT pipeline_completion_pkey PRIMARY KEY (region_id, pipeline_name, input_fingerprint, producer_version),
  CONSTRAINT pipeline_completion_completed_at_check CHECK (isfinite(completed_at)),
  CONSTRAINT pipeline_completion_source_refusals_check CHECK (jsonb_typeof(source_refusals) = 'array'),
  CONSTRAINT pipeline_completion_input_fingerprint_check CHECK (input_fingerprint ~ '[^[:space:]]'),
  CONSTRAINT pipeline_completion_producer_version_check CHECK (producer_version > 0),
  CONSTRAINT pipeline_completion_record_count_check CHECK (record_count >= 0),
  CONSTRAINT pipeline_completion_result_digest_check CHECK (result_digest ~ '[^[:space:]]'),
  CONSTRAINT pipeline_completion_overture_summary_check CHECK (
    overture_summary IS NULL OR (
      pipeline_name = 'overture-import'
      AND record_count IS NOT NULL
      AND source_refusals = '[]'::jsonb
      AND jsonb_typeof(overture_summary) = 'object'
    )
  ),
  CONSTRAINT pipeline_completion_region_id_pipeline_name_fkey FOREIGN KEY (region_id, pipeline_name)
    REFERENCES ${flyway:defaultSchema}.pipeline_configuration (region_id, pipeline_name)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.pipeline_configuration, ${flyway:defaultSchema}.pipeline_state,
  ${flyway:defaultSchema}.pipeline_completion TO providers_loader;

-- How the Places load reads Overture: one row, changed by whoever runs the service.
CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.overture_load_profile (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  catalog_url text NOT NULL CHECK (catalog_url LIKE 'https://_%'),
  interval_seconds integer NOT NULL CHECK (interval_seconds > 0),
  scan_batch_size integer NOT NULL CHECK (scan_batch_size > 0),
  write_batch_size integer NOT NULL CHECK (write_batch_size > 0),
  write_batch_gap_ms integer NOT NULL CHECK (write_batch_gap_ms >= 0)
);

INSERT INTO ${flyway:defaultSchema}.overture_load_profile
  (catalog_url, interval_seconds, scan_batch_size, write_batch_size, write_batch_gap_ms)
VALUES
  ('https://stac.overturemaps.org/catalog.json', 604800, 5000, 50, 1000)
ON CONFLICT DO NOTHING;

GRANT SELECT ON ${flyway:defaultSchema}.overture_load_profile TO providers_loader;
