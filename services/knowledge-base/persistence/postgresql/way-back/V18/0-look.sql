-- Counts what going back from V18 would change. It only reads, and runs before and after 1-table.sql: at the end all are
-- 0. The first two are asked through the catalog, so that they also work once the table is gone.
SELECT
  (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'services_knowledge'
    AND table_name = 'site_address') AS tables_to_drop,
  coalesce((SELECT (xpath('/row/count/text()', query_to_xml(
    'SELECT count(DISTINCT source_id) FROM services_knowledge.site_address', false, true, '')))[1]::text::bigint
    WHERE EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'services_knowledge'
      AND table_name = 'site_address')), 0) AS sites_in_a_round,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version = '18') AS migrations_to_forget;
