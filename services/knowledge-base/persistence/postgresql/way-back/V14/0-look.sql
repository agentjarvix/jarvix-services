-- Counts what going back from V14 would change. It only reads, and runs before and after 1-names.sql: at the end all are
-- 0.
SELECT
  (SELECT count(*) FROM services_knowledge.source AS limited
    WHERE to_jsonb(limited) ->> 'agent_ids' IS NOT NULL) AS sources_limited_to_some_agents,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_knowledge'
    AND column_name = 'platform_id') AS tables_to_rename,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version IN ('13', '14')) AS migrations_to_forget;
