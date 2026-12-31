-- Counts what going back from V4 would change. It only reads, and runs before and after 1-functions.sql: at the end all
-- are 0.
SELECT
  (SELECT count(*) FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'services_finances' AND p.proname IN ('finance_tenant_receipt_keys', 'finance_erase_tenant'))
    AS functions_to_drop,
  (SELECT count(*) FROM services_finances.flyway_schema_history WHERE version = '4') AS migrations_to_forget;
