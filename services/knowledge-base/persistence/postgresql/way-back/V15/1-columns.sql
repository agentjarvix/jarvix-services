-- V15: deletes the versions that were refused, drops the three columns it added with their checks, gives the index of
-- what waits the form it had, and removes V15 from Flyway's history, so that Flyway makes it again when the newer
-- version comes back. What answers goes on answering, and what waits goes on waiting.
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
  -- Flyway does not run V15 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '15' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V15: go back from that one first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'services_knowledge'
      AND table_name = 'document_version' AND column_name = 'refused_at') THEN
    RETURN;
  END IF;
  -- Without the column they would look like versions that wait, and somebody could confirm what was refused.
  DELETE FROM services_knowledge.document_version WHERE refused_at IS NOT NULL;
  DROP INDEX services_knowledge.document_version_waits_idx;
  -- Each check goes with its column.
  ALTER TABLE services_knowledge.document_version DROP COLUMN refused_at, DROP COLUMN refused_by;
  CREATE UNIQUE INDEX document_version_waits_idx ON services_knowledge.document_version (document_id)
    WHERE confirmed_at IS NULL;
  ALTER TABLE services_knowledge.source DROP COLUMN site_has_sign_in;
END
$$;

DELETE FROM services_knowledge.flyway_schema_history WHERE version = '15';
COMMIT;
