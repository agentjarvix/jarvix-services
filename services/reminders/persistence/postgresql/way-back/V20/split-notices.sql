-- V20's way back, for the version before, which cannot read a notice that lists many Reminders. IT CHANGES PRODUCTION DATA:
-- it needs approval on the day it is used.
-- 1. Stop the sweep of Reminders.
-- 2. Put V19's function back, as reminders_owner: replace ${flyway:defaultSchema} with services_reminders in
--    migrations/V19__reminder_due_creator.sql and run it. V20's reminder_erase_group works as V16's without such notices.
-- 3. Run this file as reminders_owner, with services_reminders as its search_path, and start the version before.
BEGIN;
-- Each Reminder of a notice not yet delivered gets a notice of its own, so none is lost.
INSERT INTO reminder_notice (id, application_id, tenant_id, body, attempts, next_attempt_at, created_at)
SELECT single.id, single.application_id, single.tenant_id,
  jsonb_set(jsonb_set(jsonb_set(single.body, '{id}', to_jsonb(single.id)), '{event}', '"reminder.due"'),
    '{payload}', single.reminder)::text,
  single.attempts, single.next_attempt_at, single.created_at
FROM (
  SELECT uuidv7() AS id, notice.application_id, notice.tenant_id, notice.body::jsonb AS body, item.value AS reminder,
    notice.attempts, notice.next_attempt_at, notice.created_at
  FROM reminder_notice notice
  CROSS JOIN LATERAL jsonb_array_elements(notice.body::jsonb -> 'payload' -> 'reminders') AS item(value)
  WHERE notice.delivered_at IS NULL AND notice.body::jsonb ->> 'event' = 'reminder.due_together'
  OFFSET 0
) single;
DELETE FROM reminder_notice WHERE delivered_at IS NULL AND body::jsonb ->> 'event' = 'reminder.due_together';
DELETE FROM flyway_schema_history WHERE version = '20';
COMMIT;
