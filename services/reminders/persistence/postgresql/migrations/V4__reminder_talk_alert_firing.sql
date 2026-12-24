-- Fire the "when talking" alerts of a person that a conversation with someone has met, once each: each is marked fired
-- and tells the application in a notice, in the same transaction. The application says whom the person talked with, a
-- person or a provider; only the alerts waiting for exactly that one, of that recipient, fire. A fired alert is never
-- fired again: it fires anew only when its target changes (reminder_sync_talk_alerts).
CREATE OR REPLACE FUNCTION public.reminder_fire_talk_alerts(fired_recipient_id text, talked_person_id text,
  talked_provider_id text)
RETURNS TABLE (reminder_id uuid, alert_index integer, title text, target_name text, notice_id uuid)
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  WITH fired AS (
    UPDATE public.reminder_talk_alert waiting SET fired_at = pg_catalog.now()
    FROM public.reminder
    WHERE reminder.id = waiting.reminder_id AND reminder.completed_at IS NULL
      AND waiting.fired_at IS NULL AND waiting.recipient_id = fired_recipient_id
      AND ((talked_person_id IS NOT NULL AND waiting.target_person_id = talked_person_id)
        OR (talked_provider_id IS NOT NULL AND waiting.target_provider_id = talked_provider_id))
    RETURNING waiting.reminder_id AS reminder_id, waiting.alert_index AS alert_index,
      waiting.recipient_id AS recipient_id,
      COALESCE(waiting.target_person_id, waiting.target_provider_id) AS target_id, reminder.title AS title,
      COALESCE(reminder.alerts -> waiting.alert_index ->> 'targetName', '') AS target_name, uuidv7() AS event_id
  ), kept AS (
    INSERT INTO public.reminder_notice (id, body, next_attempt_at)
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
REVOKE ALL ON FUNCTION public.reminder_fire_talk_alerts(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reminder_fire_talk_alerts(text, text, text) TO reminders_runtime;
