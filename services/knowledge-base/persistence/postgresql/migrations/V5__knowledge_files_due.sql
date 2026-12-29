-- A file is read again like a site: the pass that starts from nobody must see the tenants whose files are due too.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.knowledge_scopes_due(check_at timestamp with time zone)
RETURNS TABLE (application_id text, tenant_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT source.application_id, source.tenant_id FROM ${flyway:defaultSchema}.source
  WHERE source.kind IN ('SITE', 'FILE') AND source.removed_at IS NULL AND source.next_check_at <= check_at
$$;
