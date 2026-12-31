-- V16: drops the column it added with its checks, gives the check of the list of agents the form V14 gave it, and
-- removes V16 from Flyway's history, so that Flyway makes it again when the newer version comes back.
-- IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. The service is stopped first, both
-- `serve` and `check`.
BEGIN;
DO $$
DECLARE
  off bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'knowledge_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'The Knowledge Base is still connected: stop it first';
  END IF;
  -- Flyway does not run V16 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '16' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V16: go back from that one first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'services_knowledge'
      AND table_name = 'source' AND column_name = 'except_agent_ids') THEN
    RETURN;
  END IF;
  -- The version before knows no agent that is off: it would show the source to that agent.
  SELECT count(*) INTO off FROM services_knowledge.source
    WHERE removed_at IS NULL AND (cardinality(except_agent_ids) > 0 OR cardinality(agent_ids) = 0);
  IF off > 0 THEN
    RAISE EXCEPTION '% sources are off for some agent: turn each one on, or remove it, first', off;
  END IF;
  -- One that was removed answers for nobody, and takes the agents given to it when it comes back.
  UPDATE services_knowledge.source SET agent_ids = NULL WHERE cardinality(agent_ids) = 0;
  ALTER TABLE services_knowledge.source
    DROP CONSTRAINT source_agent_ids_check,
    DROP CONSTRAINT source_except_agents_of_all_check,
    DROP COLUMN except_agent_ids,
    ADD CONSTRAINT source_agent_ids_check CHECK (
      agent_ids IS NULL OR (cardinality(agent_ids) >= 1 AND array_position(agent_ids, NULL) IS NULL)
    );
END
$$;

DELETE FROM services_knowledge.flyway_schema_history WHERE version = '16';
COMMIT;
