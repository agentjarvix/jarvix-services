-- Counts what going back from V21 would change. It only reads, and runs before and after 1-names.sql: at the end all are
-- 0. The rows are read as JSON, so that it also works once the columns have their earlier names.
WITH kept AS (
  SELECT to_jsonb(list) AS item FROM services_reminders.reminder_list AS list
  UNION ALL SELECT to_jsonb(entry) FROM services_reminders.reminder AS entry
  UNION ALL SELECT to_jsonb(alert) FROM services_reminders.reminder_alert AS alert
  UNION ALL SELECT to_jsonb(talk) FROM services_reminders.reminder_talk_alert AS talk
  UNION ALL SELECT to_jsonb(notice) FROM services_reminders.reminder_notice AS notice
  UNION ALL SELECT to_jsonb(zone) FROM services_reminders.reminder_person_zone AS zone
  UNION ALL SELECT to_jsonb(member) FROM services_reminders.reminder_group_member AS member
  UNION ALL SELECT to_jsonb(routine) FROM services_reminders.routine AS routine
)
SELECT
  (SELECT count(*) FROM (
    SELECT 1 FROM kept WHERE item ? 'agent_id' GROUP BY item ->> 'platform_id', item ->> 'agent_id'
    HAVING count(DISTINCT item ->> 'tenant_id') > 1) AS shared) AS agent_ids_of_two_customers,
  (SELECT count(*) FROM services_reminders.reminder_notice
    WHERE delivered_at IS NULL AND body::jsonb ? 'externalAgentId') AS waiting_notices_to_rename,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_reminders'
    AND column_name = 'agent_id') AS tables_to_rename,
  (SELECT count(*) FROM services_reminders.flyway_schema_history WHERE version = '21') AS migrations_to_forget;
