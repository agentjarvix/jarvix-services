-- Counts what going back from V20 would delete and change. It only reads, and runs before and after 1-index.sql: at the
-- end all are 0. The sources are the ones that somebody keeps at an address that another source of the tenant has too.
SELECT
  (SELECT count(*) FROM services_knowledge.source AS kept WHERE kept.owner_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM services_knowledge.source AS other WHERE other.platform_id = kept.platform_id
      AND other.tenant_id = kept.tenant_id AND other.kind = kept.kind AND other.address = kept.address
      AND other.id <> kept.id)) AS sources_to_delete,
  (SELECT 1 - count(*) FROM pg_indexes WHERE schemaname = 'services_knowledge'
    AND indexname = 'source_address_idx') AS indexes_to_make,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version = '20') AS migrations_to_forget;
