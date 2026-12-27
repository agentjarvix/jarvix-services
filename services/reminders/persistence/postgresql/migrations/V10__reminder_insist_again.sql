-- An alert that insists until the person confirms keeps its repetition when it fires: in the same change, the next one at
-- the same time of the next day, so Jarvix repeats without anyone having to ask. Each repetition has its own key. The
-- repetitions are the alerts whose key starts with reminder-insist:. There is at most one waiting per Reminder and
-- recipient, however many insisting alerts the Reminder has, and none for a Reminder written to someone outside the
-- group, whose notice ends once it is sent.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_notify_due_alerts(sweep_at timestamp with time zone, max_alerts integer)
RETURNS integer
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  WITH due AS (
    SELECT alert.id, alert.reminder_id, alert.recipient_id, alert.due_at, alert.insist_until_confirmed,
      alert.idempotency_key, alert.tenant_id, reminder.title, reminder.daily_summary, reminder.assignee_id,
      reminder.recipient, reminder.case_id, reminder.notes, uuidv7() AS event_id
    FROM ${flyway:defaultSchema}.reminder_alert alert
    JOIN ${flyway:defaultSchema}.reminder ON reminder.id = alert.reminder_id
    WHERE alert.notified_at IS NULL AND alert.due_at <= sweep_at
    ORDER BY alert.due_at, alert.id
    LIMIT max_alerts
    FOR UPDATE OF alert SKIP LOCKED
  ), marked AS (
    UPDATE ${flyway:defaultSchema}.reminder_alert SET notified_at = sweep_at
    FROM due WHERE reminder_alert.id = due.id
    RETURNING reminder_alert.id
  ), repeated AS (
    INSERT INTO ${flyway:defaultSchema}.reminder_alert (reminder_id, recipient_id, due_at, insist_until_confirmed, idempotency_key)
    SELECT DISTINCT ON (due.reminder_id, due.recipient_id) due.reminder_id, due.recipient_id,
      due.due_at + interval '1 day', true,
      'reminder-insist:' || due.reminder_id || ':' || due.recipient_id || ':'
        || to_char((due.due_at + interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    FROM due
    WHERE due.insist_until_confirmed AND NOT due.daily_summary AND due.recipient IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM ${flyway:defaultSchema}.reminder_alert waiting
        WHERE waiting.reminder_id = due.reminder_id AND waiting.recipient_id = due.recipient_id
          AND waiting.notified_at IS NULL AND waiting.idempotency_key LIKE 'reminder-insist:%'
          AND waiting.id NOT IN (SELECT firing.id FROM due firing))
    ORDER BY due.reminder_id, due.recipient_id, due.due_at
    ON CONFLICT ON CONSTRAINT reminder_alert_idempotency_key_unique DO NOTHING
    RETURNING reminder_alert.id
  ), kept AS (
    INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
    SELECT due.event_id, jsonb_build_object(
      'id', due.event_id,
      'event', CASE WHEN due.daily_summary THEN 'reminder.daily_summary_due' ELSE 'reminder.due' END,
      'externalTenantId', due.tenant_id,
      'sequence', NULL,
      'createdAt', to_char(sweep_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'payload', CASE WHEN due.daily_summary THEN jsonb_build_object(
          'reminderId', due.reminder_id, 'recipientId', due.recipient_id,
          'dueAt', to_char(due.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'idempotencyKey', due.idempotency_key)
        ELSE jsonb_build_object(
          'reminderId', due.reminder_id, 'recipientId', due.recipient_id, 'title', due.title,
          'dueAt', to_char(due.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'insistUntilConfirmed', due.insist_until_confirmed, 'idempotencyKey', due.idempotency_key,
          'assigneeId', due.assignee_id, 'recipient', due.recipient, 'caseId', due.case_id,
          'notes', due.notes) END
    )::text, sweep_at
    FROM due
    RETURNING reminder_notice.id
  )
  SELECT count(*)::integer FROM marked
$$;

-- Bring a Reminder's alert rows in line with its due date, alerts and recipients, as before, but a waiting repetition of
-- an insisting alert is not one of the Reminder's own alerts: it stays through an edit and goes only with the Reminder
-- completed.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_reschedule_alerts(target_reminder_id uuid, recipients jsonb)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM ${flyway:defaultSchema}.reminder_alert
  WHERE reminder_alert.reminder_id = target_reminder_id AND reminder_alert.notified_at IS NULL
    AND reminder_alert.idempotency_key NOT IN (
      SELECT alert.idempotency_key FROM ${flyway:defaultSchema}.reminder_scheduled_alerts(target_reminder_id, recipients) alert)
    AND (reminder_alert.idempotency_key NOT LIKE 'reminder-insist:%'
      OR EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder WHERE reminder.id = target_reminder_id
        AND reminder.completed_at IS NOT NULL));
  PERFORM ${flyway:defaultSchema}.reminder_schedule_alerts(target_reminder_id, recipients);
  PERFORM ${flyway:defaultSchema}.reminder_sync_talk_alerts(target_reminder_id);
END
$$;

-- Move the waiting repetition of an insisting alert, for a recipient, to the moment they chose: a date and time in their
-- time zone. It creates none: without one waiting it changes nothing. It returns how many are waiting at that moment, so
-- calling it again with the same moment answers the same.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_insist_again(target_reminder_id uuid, insisted_recipient_id text,
  insist_at timestamp without time zone, insist_zone text)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  moved timestamp with time zone := insist_at AT TIME ZONE insist_zone;
  new_key text := 'reminder-insist:' || target_reminder_id || ':' || insisted_recipient_id || ':'
    || to_char(moved AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  count integer;
BEGIN
  IF EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_alert WHERE reminder_alert.idempotency_key = new_key) THEN
    RETURN (SELECT count(*)::integer FROM ${flyway:defaultSchema}.reminder_alert
      JOIN ${flyway:defaultSchema}.reminder ON reminder.id = reminder_alert.reminder_id
      WHERE reminder_alert.idempotency_key = new_key AND reminder_alert.reminder_id = target_reminder_id
        AND reminder_alert.notified_at IS NULL AND reminder.completed_at IS NULL);
  END IF;
  UPDATE ${flyway:defaultSchema}.reminder_alert SET due_at = moved, idempotency_key = new_key
  WHERE reminder_alert.id = (
      SELECT waiting.id FROM ${flyway:defaultSchema}.reminder_alert waiting
      WHERE waiting.reminder_id = target_reminder_id AND waiting.recipient_id = insisted_recipient_id
        AND waiting.notified_at IS NULL AND waiting.idempotency_key LIKE 'reminder-insist:%'
      ORDER BY waiting.due_at, waiting.id LIMIT 1)
    AND reminder_alert.notified_at IS NULL
    AND EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL);
  GET DIAGNOSTICS count = ROW_COUNT;
  RETURN count;
END
$$;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_insist_again(uuid, text, timestamp without time zone, text)
  TO reminders_runtime;
