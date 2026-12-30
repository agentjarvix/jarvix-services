-- The sources that were never read, for the first-load lane: a pass that starts from nobody reads them ahead of every
-- re-check, across tenants. They come interleaved by tenant (each tenant's first, then each tenant's second, ...), so a
-- customer with fifty files does not hold back the next customer's three. Like `knowledge_scopes_due`, it reads past
-- the isolation of tenants and gives back only ids; the claim itself, and everything after it, acts for one tenant.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.knowledge_first_load_due(check_at timestamp with time zone, max_rows integer)
RETURNS TABLE (application_id text, tenant_id text, source_id uuid, kind text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT ranked.application_id, ranked.tenant_id, ranked.id, ranked.kind FROM (
    SELECT source.application_id, source.tenant_id, source.id, source.kind, source.created_at,
      row_number() OVER (PARTITION BY source.application_id, source.tenant_id ORDER BY source.created_at, source.id) AS position
    FROM ${flyway:defaultSchema}.source
    WHERE source.kind IN ('SITE', 'FILE') AND source.removed_at IS NULL AND source.last_checked_at IS NULL
      AND source.next_check_at <= check_at
  ) ranked
  ORDER BY ranked.position, ranked.created_at, ranked.id
  LIMIT max_rows
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.knowledge_first_load_due(timestamp with time zone, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.knowledge_first_load_due(timestamp with time zone, integer) TO knowledge_runtime;
