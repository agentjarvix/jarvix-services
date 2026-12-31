-- V4: removes the two functions that erase a customer, and removes the version from Flyway's history, so that Flyway makes
-- it again when the newer version comes back. IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is
-- used. The service is stopped first. No row changes: the migration only added the functions.
BEGIN;
DO $back$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'finances_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'Finances is still connected: stop it first';
  END IF;
  -- Flyway does not run the version again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_finances.flyway_schema_history AS later
      JOIN services_finances.flyway_schema_history AS made
        ON made.version = '4' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V4: go back from that one first';
  END IF;
END
$back$;

DROP FUNCTION IF EXISTS services_finances.finance_tenant_receipt_keys();
DROP FUNCTION IF EXISTS services_finances.finance_erase_tenant();
DELETE FROM services_finances.flyway_schema_history WHERE version = '4';
COMMIT;
