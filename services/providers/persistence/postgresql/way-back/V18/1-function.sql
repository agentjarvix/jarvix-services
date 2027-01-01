-- V18: gives back V16's function, which leaves the customer's counts of the live search, drops the owner's policy on them,
-- and removes the version from Flyway's history, so that Flyway makes it again when the newer version comes back. IT
-- CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. No row changes, and the service may go on.
BEGIN;
DO $back$
BEGIN
  -- Flyway does not run the version again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_providers.flyway_schema_history AS later
      JOIN services_providers.flyway_schema_history AS made
        ON made.version = '18' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V18: go back from that one first';
  END IF;
  -- Once V17 and V16 went back too, there is no table and no function to change, and a later run leaves it so.
  IF NOT EXISTS (SELECT 1 FROM services_providers.flyway_schema_history WHERE version = '18') THEN RETURN; END IF;

  DROP POLICY IF EXISTS owner_access ON services_providers.live_search_use;
  CREATE OR REPLACE FUNCTION services_providers.provider_erase_tenant()
  RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DELETE FROM services_providers.provider_history
    WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
      AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
    DELETE FROM services_providers.provider_preference
    WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
      AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
    DELETE FROM services_providers.neighbors_offer
    WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
      AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  $$;
END
$back$;

DELETE FROM services_providers.flyway_schema_history WHERE version = '18';
COMMIT;
