-- V9: drops the index and the three columns it added, and removes V9 from Flyway's history, so that Flyway makes it again
-- when the newer version comes back. The notes stay, with their text: only which passage each one replaces is lost.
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
  -- Flyway does not run V9 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '9' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V9: go back from that one first';
  END IF;
END
$$;

-- The checks and the index go with their columns; the index is named so that nothing here is implied.
DROP INDEX IF EXISTS services_knowledge.source_replaces_idx;
ALTER TABLE services_knowledge.source DROP CONSTRAINT IF EXISTS source_replaces_is_note;
ALTER TABLE services_knowledge.source DROP COLUMN IF EXISTS replaces_key, DROP COLUMN IF EXISTS replaces_version;
ALTER TABLE services_knowledge.passage DROP COLUMN IF EXISTS page;

DELETE FROM services_knowledge.flyway_schema_history WHERE version = '9';
COMMIT;
