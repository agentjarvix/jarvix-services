-- Erase a tenant: everything the tenant holds, as the right to be forgotten asks when an agent is deleted: the lists with
-- their Reminders, alerts and talk alerts, the notices delivered or not, the zones and the group members the application
-- told of. It returns how many rows went. Calling it again changes nothing. It acts only on the tenant the transaction
-- names in app.application_id and app.tenant_id, as every other function does. Each delete names the tenant itself, so a
-- connection that row level security does not bind, as the owner's, still erases this tenant only. With no tenant named,
-- nothing matches and nothing goes.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_erase_tenant()
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  removed integer := 0;
  counted integer;
BEGIN
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_talk_alert
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_alert
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_list
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_person_zone
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_group_member
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  RETURN removed;
END
$$;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_erase_tenant() TO reminders_runtime;
