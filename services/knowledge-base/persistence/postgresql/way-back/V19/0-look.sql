-- Counts what going back from V19 would delete and change. It only reads, and runs before and after 1-owner.sql: at the
-- end all are 0. The first two are asked through the row as JSON, so that they also work once the column is gone.
SELECT
  (SELECT count(*) FROM services_knowledge.source AS kept
    WHERE to_jsonb(kept) ->> 'owner_id' IS NOT NULL) AS sources_to_delete,
  (SELECT count(DISTINCT to_jsonb(kept) ->> 'owner_id') FROM services_knowledge.source AS kept)
    AS people_and_groups_that_lose_them,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_knowledge'
    AND table_name = 'source' AND column_name = 'owner_id') AS columns_to_drop,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version = '19') AS migrations_to_forget;
