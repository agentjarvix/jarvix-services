-- Counts what going back from V18 would change. It only reads, and runs before and after 1-function.sql: at the end all
-- are 0.
SELECT
  (SELECT count(*) FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'services_providers' AND p.proname = 'provider_erase_tenant'
      AND p.prosrc LIKE '%live_search_use%') AS functions_to_restore,
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'services_providers' AND tablename = 'live_search_use'
    AND policyname = 'owner_access') AS policies_to_drop,
  (SELECT count(*) FROM services_providers.flyway_schema_history WHERE version = '18') AS migrations_to_forget;
