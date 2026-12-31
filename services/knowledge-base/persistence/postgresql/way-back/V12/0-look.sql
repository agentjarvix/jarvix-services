-- Counts what going back from V12 would change. It only reads, and runs before and after 1-columns.sql: at the end all
-- are 0. The counts of rows are asked through the row as JSON, so that they also work once the columns are gone.
SELECT
  (SELECT count(*) FROM services_knowledge.document_version AS version
    WHERE to_jsonb(version) ? 'confirmed_at' AND to_jsonb(version) ->> 'confirmed_at' IS NULL) AS versions_that_wait,
  (SELECT count(*) FROM services_knowledge.document_version AS version
    WHERE to_jsonb(version) ->> 'confirmed_by' IS NOT NULL) AS versions_a_person_confirmed,
  (SELECT count(*) FROM services_knowledge.document_version AS version
    WHERE to_jsonb(version) ->> 'guidance_digest' IS NOT NULL) AS versions_the_guidance_allowed,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_knowledge'
    AND table_name = 'document_version' AND column_name IN ('confirmed_at', 'confirmed_by', 'guidance_digest'))
    AS columns_to_drop,
  (SELECT count(*) FROM services_knowledge.flyway_schema_history WHERE version = '12') AS migrations_to_forget;
