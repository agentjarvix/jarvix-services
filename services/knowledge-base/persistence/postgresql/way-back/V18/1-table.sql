-- V18: drops the table it made and removes V18 from Flyway's history, so that Flyway makes it again when the newer version
-- comes back.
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
  -- Flyway does not run V18 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '18' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V18: go back from that one first';
  END IF;
END
$$;

DROP TABLE IF EXISTS services_knowledge.site_address;
DELETE FROM services_knowledge.flyway_schema_history WHERE version = '18';
COMMIT;
