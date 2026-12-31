-- V17: drops the column it added and removes V17 from Flyway's history, so that Flyway makes it again when the newer
-- version comes back.
-- IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. The service is stopped first, both
-- `serve` and `check`.
BEGIN;
DO $$
DECLARE
  limited bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'knowledge_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'The Knowledge Base is still connected: stop it first';
  END IF;
  -- Flyway does not run V17 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '17' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V17: go back from that one first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'services_knowledge'
      AND table_name = 'source' AND column_name = 'team_only') THEN
    RETURN;
  END IF;
  -- The version before knows no source for the team only: it would show the source to a customer. A removed one counts
  -- as well, because the corrections of a site outlive it.
  SELECT count(*) INTO limited FROM services_knowledge.source WHERE team_only;
  IF limited > 0 THEN
    RAISE EXCEPTION '% sources are for the team only: turn each one off, first', limited;
  END IF;
  ALTER TABLE services_knowledge.source DROP COLUMN team_only;
END
$$;

DELETE FROM services_knowledge.flyway_schema_history WHERE version = '17';
COMMIT;
