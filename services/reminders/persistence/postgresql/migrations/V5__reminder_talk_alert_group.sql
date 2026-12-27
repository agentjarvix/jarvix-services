-- Fire the "when talking" alerts, as V4 did, now also for a group's conversation. In a group (the application gives
-- its id) a person who talks is talked with by the group: every alert waiting for that person fires for every other
-- member of the group the application last told, never for the talker. A provider talks with the group as a whole:
-- their alerts fire for every such member, with no talker to leave out. Without a group, only the caller's alerts
-- fire. The same guard (fired_at IS NULL) and the same idempotency key
-- keep each alert firing once; a notice is kept for each, together with its fired_at.
DROP FUNCTION IF EXISTS ${flyway:defaultSchema}.reminder_fire_talk_alerts(text, text, text);
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_fire_talk_alerts(fired_recipient_id text, talked_person_id text,
  talked_provider_id text, in_group_id text)
RETURNS TABLE (reminder_id uuid, alert_index integer, title text, target_name text, notice_id uuid)
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  WITH fired AS (
    UPDATE ${flyway:defaultSchema}.reminder_talk_alert waiting SET fired_at = pg_catalog.now()
    FROM ${flyway:defaultSchema}.reminder
    WHERE reminder.id = waiting.reminder_id AND reminder.completed_at IS NULL
      AND waiting.fired_at IS NULL
      AND ((talked_person_id IS NOT NULL AND waiting.target_person_id = talked_person_id)
        OR (talked_provider_id IS NOT NULL AND waiting.target_provider_id = talked_provider_id))
      AND CASE WHEN in_group_id IS NOT NULL
        THEN EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
            WHERE member.group_id = in_group_id AND member.person_id = waiting.recipient_id)
          AND (talked_person_id IS NULL OR waiting.recipient_id <> talked_person_id)
        ELSE waiting.recipient_id = fired_recipient_id
      END
    RETURNING waiting.reminder_id AS reminder_id, waiting.alert_index AS alert_index,
      waiting.recipient_id AS recipient_id,
      COALESCE(waiting.target_person_id, waiting.target_provider_id) AS target_id, reminder.title AS title,
      COALESCE(reminder.alerts -> waiting.alert_index ->> 'targetName', '') AS target_name, uuidv7() AS event_id
  ), kept AS (
    INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
    SELECT fired.event_id, jsonb_build_object(
      'id', fired.event_id, 'event', 'reminder.talk_alert_fired',
      'externalTenantId', current_setting('app.tenant_id', true), 'sequence', NULL,
      'createdAt', to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'payload', jsonb_build_object('reminderId', fired.reminder_id, 'alertIndex', fired.alert_index,
        'recipientId', fired.recipient_id, 'title', fired.title, 'targetName', fired.target_name,
        'idempotencyKey', 'reminder-talk:' || fired.reminder_id || ':' || fired.alert_index || ':'
          || fired.recipient_id || ':' || fired.target_id))::text, pg_catalog.now()
    FROM fired
    RETURNING reminder_notice.id
  )
  SELECT fired.reminder_id, fired.alert_index, fired.title, fired.target_name, fired.event_id FROM fired
  ORDER BY fired.reminder_id, fired.alert_index
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_fire_talk_alerts(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_fire_talk_alerts(text, text, text, text) TO reminders_runtime;
