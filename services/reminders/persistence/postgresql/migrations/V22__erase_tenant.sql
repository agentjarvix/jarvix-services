-- #162: the last agent of a customer was erased, and what the customer kept goes too, whichever agent kept it: its lists,
-- Reminders, alerts, talk alerts, notices, routines, zones and group members. This is what leaves nothing behind when an
-- agent was erased before the service could be told, or when an erasure stopped half-way.
--
-- A call is bound to one agent by row-level security, so the runtime role cannot see the other agents' rows. The function
-- runs with the rights of its owner, reminders_owner, instead, whose policy on these tables lets it see every row. It takes
-- no argument: the platform and the customer come from the call's own settings, and either one missing matches nothing, so
-- the reach is the customer that the verified call names and no other.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_erase_tenant()
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.reminder_talk_alert
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.reminder_alert
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.reminder
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.reminder_list
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.reminder_person_zone
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.reminder_group_member
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.routine
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_erase_tenant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_erase_tenant() TO reminders_runtime;
