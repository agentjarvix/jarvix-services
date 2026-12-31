-- V12: deletes the versions that wait, drops the index and the three columns it added, and removes V12 from Flyway's
-- history, so that Flyway makes it again when the newer version comes back. What answers goes on answering.
-- IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. The service is stopped first, both
-- `serve` and `check`.
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'knowledge_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'The Knowledge Base is still connected: stop it first';
  END IF;
  -- Flyway does not run V12 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '12' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V12: go back from that one first';
  END IF;
  -- Nobody confirmed them, so they never answered. Without the column they would look like versions that did.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'services_knowledge'
      AND table_name = 'document_version' AND column_name = 'confirmed_at') THEN
    DELETE FROM services_knowledge.document_version WHERE confirmed_at IS NULL;
  END IF;
END
$$;

DROP INDEX IF EXISTS services_knowledge.document_version_waits_idx;
ALTER TABLE services_knowledge.document_version
  DROP CONSTRAINT IF EXISTS document_version_waits_closed,
  DROP CONSTRAINT IF EXISTS document_version_one_confirmation;
ALTER TABLE services_knowledge.document_version
  DROP COLUMN IF EXISTS confirmed_at, DROP COLUMN IF EXISTS confirmed_by, DROP COLUMN IF EXISTS guidance_digest;

DELETE FROM services_knowledge.flyway_schema_history WHERE version = '12';
COMMIT;
