-- V19: DELETES what people and groups kept, then gives the policy of the sources the form it had, drops the
-- index and the column and removes V19 from Flyway's history, so that Flyway makes it again when the newer version comes back.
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
  -- Flyway does not run V19 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '19' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V19: go back from that one first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'services_knowledge'
      AND table_name = 'source' AND column_name = 'owner_id') THEN
    RETURN;
  END IF;
  -- First of all: without the column, what one person kept would be the customer's, and answer everybody.
  DELETE FROM services_knowledge.source WHERE owner_id IS NOT NULL;
  ALTER POLICY tenant_isolation ON services_knowledge.source
    USING (platform_id = nullif(current_setting('app.platform_id', true), '')
      AND tenant_id = nullif(current_setting('app.tenant_id', true), ''))
    WITH CHECK (platform_id = nullif(current_setting('app.platform_id', true), '')
      AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));
  DROP INDEX services_knowledge.source_owner_address_idx;
  ALTER TABLE services_knowledge.source DROP COLUMN owner_id;
END
$$;

DELETE FROM services_knowledge.flyway_schema_history WHERE version = '19';
COMMIT;
