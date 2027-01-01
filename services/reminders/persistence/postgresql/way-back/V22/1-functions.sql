-- V22: removes the function that erases a customer, and removes the version from Flyway's history, so that Flyway makes it
-- again when the newer version comes back. IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used.
-- The service is stopped first, both `serve` and `sweep`. No row changes: the migration only added the function.
BEGIN;
DO $back$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'reminders_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'Reminders is still connected: stop it first';
  END IF;
  -- Flyway does not run the version again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_reminders.flyway_schema_history AS later
      JOIN services_reminders.flyway_schema_history AS made
        ON made.version = '22' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V22: go back from that one first';
  END IF;
  -- Once V21 went back too, the function that erases one agent has this name again. V22's is told from it by running with
  -- its owner's rights, so a later run of this script leaves the other one alone.
  IF EXISTS (SELECT 1 FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = 'services_reminders' AND p.proname = 'reminder_erase_tenant' AND p.prosecdef) THEN
    DROP FUNCTION services_reminders.reminder_erase_tenant();
  END IF;
END
$back$;

DELETE FROM services_reminders.flyway_schema_history WHERE version = '22';
COMMIT;
