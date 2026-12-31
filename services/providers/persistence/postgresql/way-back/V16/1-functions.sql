-- V16: removes the function that erases a customer, and removes the version from Flyway's history, so that Flyway makes it
-- again when the newer version comes back. IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used.
-- The service is stopped first. No row changes: the migration only added the function.
BEGIN;
DO $back$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'providers_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'Providers is still connected: stop it first';
  END IF;
  -- Flyway does not run the version again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_providers.flyway_schema_history AS later
      JOIN services_providers.flyway_schema_history AS made
        ON made.version = '16' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V16: go back from that one first';
  END IF;
END
$back$;

DROP FUNCTION IF EXISTS services_providers.provider_erase_tenant();
DELETE FROM services_providers.flyway_schema_history WHERE version = '16';
COMMIT;
