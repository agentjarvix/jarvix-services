-- Counts what going back from V17 would change; a source that was removed is counted too, because a correction outlives
-- its site. It only reads, and runs before and after 1-columns.sql: at the end all are 0. The first count is asked
-- through the row as JSON, so that it also works once the column is gone.
SELECT
  (SELECT count(*) FROM services_knowledge.source AS limited
    WHERE coalesce(to_jsonb(limited) -> 'team_only', 'false'::jsonb) = 'true'::jsonb) AS sources_for_the_team_only,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_knowledge'
    AND table_name = 'source' AND column_name = 'team_only') AS columns_to_drop,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version = '17') AS migrations_to_forget;
