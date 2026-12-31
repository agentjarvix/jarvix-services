-- V13's way back: removes V13 from Flyway's history, so that the version before starts and Flyway makes it again when the
-- newer version comes back. The table `overture_scan_progress` stays: the version before does not read it, and V13
-- makes it with IF NOT EXISTS, so it keeps where each load of a city had stopped. Nothing else changes.
-- IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. The service is stopped first, both
-- `serve` and the loaders. It runs as the owner of the tables, after the way back of V14.
BEGIN;
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND (pg_has_role(login.oid, 'providers_runtime', 'MEMBER') OR pg_has_role(login.oid, 'providers_loader', 'MEMBER'))) THEN
    RAISE EXCEPTION 'Providers is still connected: stop it first';
  END IF;
  -- Flyway does not run the version again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_providers.flyway_schema_history AS later
      JOIN services_providers.flyway_schema_history AS made
        ON made.version = '13' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V13: go back from that one first';
  END IF;
END
$check$;

DELETE FROM services_providers.flyway_schema_history WHERE version = '13';
COMMIT;
