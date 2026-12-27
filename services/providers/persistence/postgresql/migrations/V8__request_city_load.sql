-- A search that lands on a city asks for its Places load to start. It is the one write the answering process makes to
-- the pipeline: the row an administrator would add to enable the Overture load of a city, and nothing else. The
-- function runs as its owner, so the answering login holds no grant on any pipeline table; it names no pipeline
-- argument, so it can enable no other load, and it changes nothing that already exists.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.request_city_load(requested_region_id uuid)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH new_configuration AS (
    INSERT INTO ${flyway:defaultSchema}.pipeline_configuration (region_id, pipeline_name, parameters)
    VALUES (requested_region_id, 'overture-import', '{}'::jsonb)
    ON CONFLICT (region_id, pipeline_name) DO NOTHING
    RETURNING region_id, pipeline_name
  )
  INSERT INTO ${flyway:defaultSchema}.pipeline_state (region_id, pipeline_name, mode, state, settings)
  SELECT region_id, pipeline_name, 'LIVE', 'ENABLED', '{}'::jsonb FROM new_configuration
$$;

ALTER FUNCTION ${flyway:defaultSchema}.request_city_load(uuid) OWNER TO providers_owner;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.request_city_load(uuid) FROM PUBLIC;
-- USAGE on the schema only lets the login name the function; it gives no access to a table in it.
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.request_city_load(uuid) TO providers_runtime;
