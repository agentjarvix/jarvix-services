-- Counts what going back from V9 would change. It only reads, and runs before and after 1-columns.sql: at the end all
-- are 0. The two counts of rows are asked through the row as JSON, so that they also work once the columns are gone.
SELECT
  (SELECT count(*) FROM services_knowledge.source WHERE to_jsonb(source) ->> 'replaces_key' IS NOT NULL)
    AS notes_that_replace_a_passage,
  (SELECT count(*) FROM services_knowledge.passage WHERE to_jsonb(passage) ->> 'page' IS NOT NULL)
    AS passages_with_a_page,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_knowledge'
    AND (table_name, column_name) IN (('source', 'replaces_key'), ('source', 'replaces_version'), ('passage', 'page')))
    AS columns_to_drop,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version = '9') AS migrations_to_forget;
