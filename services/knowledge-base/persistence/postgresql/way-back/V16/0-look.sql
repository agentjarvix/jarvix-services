-- Counts what going back from V16 would change; a source that was removed answers for nobody and is not counted. It only reads, and runs before and after 1-columns.sql: at the end all
-- are 0. The first count is asked through the row as JSON, so that it also works once the column is gone.
SELECT
  (SELECT count(*) FROM services_knowledge.source AS off
    WHERE off.removed_at IS NULL
      AND (jsonb_array_length(coalesce(to_jsonb(off) -> 'except_agent_ids', '[]')) > 0 OR off.agent_ids = '{}')) AS sources_off_for_some_agent,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_knowledge'
    AND table_name = 'source' AND column_name = 'except_agent_ids') AS columns_to_drop,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version = '16') AS migrations_to_forget;
