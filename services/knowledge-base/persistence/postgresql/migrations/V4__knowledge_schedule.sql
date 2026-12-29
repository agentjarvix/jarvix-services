-- The application and the tenant of every site that is due to be read again, for a pass that starts from nobody. It
-- reads past the isolation of tenants and gives back nothing but their ids; everything after it acts for one tenant.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.knowledge_scopes_due(check_at timestamp with time zone)
RETURNS TABLE (application_id text, tenant_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT source.application_id, source.tenant_id FROM ${flyway:defaultSchema}.source
  WHERE source.kind = 'SITE' AND source.removed_at IS NULL AND source.next_check_at <= check_at
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.knowledge_scopes_due(timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.knowledge_scopes_due(timestamp with time zone) TO knowledge_runtime;
