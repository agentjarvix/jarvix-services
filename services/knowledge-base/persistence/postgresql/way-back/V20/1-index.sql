-- V20: DELETES what people and groups keep at an address that another source of the same tenant has too, makes the index
-- that V20 dropped and removes V20 from Flyway's history, so that Flyway drops it again when the newer version comes back.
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
  -- Flyway does not run V20 again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '20' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V20: go back from that one first';
  END IF;
  -- The index takes one source for an address in the whole tenant. The customer's stays.
  DELETE FROM services_knowledge.source AS kept WHERE kept.owner_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM services_knowledge.source AS other WHERE other.platform_id = kept.platform_id
      AND other.tenant_id = kept.tenant_id AND other.kind = kept.kind AND other.address = kept.address
      AND other.id <> kept.id);
  CREATE UNIQUE INDEX IF NOT EXISTS source_address_idx
    ON services_knowledge.source (platform_id, tenant_id, kind, address);
END
$$;

DELETE FROM services_knowledge.flyway_schema_history WHERE version = '20';
COMMIT;
