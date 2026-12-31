-- What was born in a Group goes to the Group, also when it is assigned, and a person can ask to change the place of one
-- Reminder, in both directions.

-- True when the alerts of a Reminder on a Group's list go in private, to its assignee or, with none, to its creator. Null
-- when they go to the Group. It means nothing on a person's list.
ALTER TABLE ${flyway:defaultSchema}.reminder ADD COLUMN IF NOT EXISTS alerts_in_private boolean;

-- The alerts a Reminder should have scheduled now. Whom they reach: the creator of a delegated Reminder; the owner of a
-- person's list; on a Group's list, the assignee, or the creator with none, of a daily summary and of a Reminder whose
-- alerts were asked for in private; otherwise the Group. An assignee who has left the Group has none, there or in
-- private, until they are back; a Group whose members were never told takes any assignee, as assigning does. The Group's alert is at its moment in the kept time zone of the
-- assignee, or of the creator with none, or, where none is kept, in the zone the caller names for the Group.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_scheduled_alerts(target_reminder_id uuid, recipients jsonb)
RETURNS TABLE (recipient_id text, due_at timestamp with time zone, insist_until_confirmed boolean,
  idempotency_key text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH target AS (
    SELECT reminder.id, reminder.alerts, reminder.due_date, reminder.due_time, reminder.assignee_id,
      reminder.recipient, reminder.created_by_id, reminder.daily_summary, reminder.alerts_in_private,
      reminder.application_id, reminder.tenant_id, list.owner_id, list.owner_kind
    FROM ${flyway:defaultSchema}.reminder JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
    WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL
  ), chosen AS (
    SELECT target.owner_id, target.owner_kind, target.application_id, target.tenant_id,
      COALESCE(target.assignee_id, target.created_by_id) AS whose_id,
      CASE WHEN target.recipient IS NOT NULL THEN target.created_by_id
        WHEN target.owner_kind <> 'GROUP' THEN target.owner_id
        WHEN target.daily_summary OR target.alerts_in_private THEN COALESCE(target.assignee_id, target.created_by_id)
        WHEN target.assignee_id IS NULL
          OR NOT EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
            WHERE member.application_id = target.application_id AND member.tenant_id = target.tenant_id
              AND member.group_id = target.owner_id)
          OR EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
            WHERE member.application_id = target.application_id AND member.tenant_id = target.tenant_id
              AND member.group_id = target.owner_id AND member.person_id = target.assignee_id)
          THEN target.owner_id
        ELSE target.assignee_id END AS id
    FROM target
  ), named AS (
    SELECT item."ownerId" AS owner_id, item."recipientId" AS id, item."timeZone" AS time_zone
    FROM jsonb_to_recordset(recipients) AS item("ownerId" text, "recipientId" text, "timeZone" text)
  ), recipient AS (
    SELECT named.id, named.time_zone FROM chosen
    JOIN named ON named.owner_id = chosen.owner_id AND named.id = chosen.id
    WHERE NOT (chosen.owner_kind = 'GROUP' AND chosen.id = chosen.owner_id)
    UNION ALL
    SELECT chosen.id, COALESCE((
      SELECT zone.time_zone FROM ${flyway:defaultSchema}.reminder_person_zone zone
      WHERE zone.application_id = chosen.application_id AND zone.tenant_id = chosen.tenant_id
        AND zone.person_id = chosen.whose_id), (
      SELECT named.time_zone FROM named WHERE named.owner_id = chosen.owner_id
      ORDER BY named.id = chosen.owner_id DESC, named.id
      LIMIT 1))
    FROM chosen
    WHERE chosen.owner_kind = 'GROUP' AND chosen.id = chosen.owner_id
  ), instant AS (
    SELECT recipient.id AS recipient_id, alert.ordinality - 1 AS alert_index,
      COALESCE((alert.value ->> 'insistUntilConfirmed')::boolean, false) AS insist_until_confirmed,
      CASE alert.value ->> 'kind'
        WHEN 'AT' THEN (alert.value ->> 'at')::timestamp without time zone AT TIME ZONE recipient.time_zone
        WHEN 'BEFORE_DUE' THEN CASE
          WHEN target.due_time IS NULL THEN
            (((target.due_date + time '09:00') - make_interval(mins => (alert.value ->> 'offsetMinutes')::integer))::date
              + time '09:00') AT TIME ZONE recipient.time_zone
          ELSE ((target.due_date + target.due_time) AT TIME ZONE recipient.time_zone)
            - make_interval(mins => (alert.value ->> 'offsetMinutes')::integer)
        END
      END AS due_at
    FROM target
    CROSS JOIN LATERAL jsonb_array_elements(target.alerts) WITH ORDINALITY AS alert(value, ordinality)
    CROSS JOIN recipient
  )
  SELECT instant.recipient_id, instant.due_at, instant.insist_until_confirmed,
    'reminder-alert:' || target_reminder_id || ':' || instant.alert_index || ':' || instant.recipient_id || ':'
      || to_char(instant.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  FROM instant
  WHERE instant.due_at IS NOT NULL
$$;

-- V14's function, with the creator as the person of a Reminder with no assignee whose alerts go in private.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_reschedule_alerts(target_reminder_id uuid, recipients jsonb)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM ${flyway:defaultSchema}.reminder_alert
  WHERE reminder_alert.reminder_id = target_reminder_id AND reminder_alert.notified_at IS NULL
    AND reminder_alert.idempotency_key NOT IN (
      SELECT alert.idempotency_key FROM ${flyway:defaultSchema}.reminder_scheduled_alerts(target_reminder_id, recipients) alert)
    AND (reminder_alert.idempotency_key NOT LIKE 'reminder-insist:%'
      OR EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder
        JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
        WHERE reminder.id = target_reminder_id AND (reminder.completed_at IS NOT NULL
          OR reminder_alert.recipient_id IS DISTINCT FROM
            CASE WHEN list.owner_kind <> 'GROUP' THEN list.owner_id
              WHEN reminder.alerts_in_private THEN COALESCE(reminder.assignee_id, reminder.created_by_id)
              ELSE reminder.assignee_id END)));
  PERFORM ${flyway:defaultSchema}.reminder_schedule_alerts(target_reminder_id, recipients);
  PERFORM ${flyway:defaultSchema}.reminder_sync_talk_alerts(target_reminder_id);
END
$$;

-- V14's function: the Group's alert follows the time zone of the assignee, or of the creator with none.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_reschedule_recipient(changed_recipient_id text, recipients jsonb)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target uuid;
  rescheduled integer := 0;
BEGIN
  FOR target IN SELECT DISTINCT reminder_alert.reminder_id FROM ${flyway:defaultSchema}.reminder_alert
    JOIN ${flyway:defaultSchema}.reminder ON reminder.id = reminder_alert.reminder_id
    JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
    WHERE reminder_alert.notified_at IS NULL AND (reminder_alert.recipient_id = changed_recipient_id
      OR (list.owner_kind = 'GROUP' AND reminder_alert.recipient_id = list.owner_id
        AND COALESCE(reminder.assignee_id, reminder.created_by_id) = changed_recipient_id))
  LOOP
    PERFORM ${flyway:defaultSchema}.reminder_reschedule_alerts(target, recipients);
    rescheduled := rescheduled + 1;
  END LOOP;
  RETURN rescheduled;
END
$$;

-- The next occurrence of a recurring Reminder keeps where its alerts go.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_complete_occurrence(target_reminder_id uuid, completer_today date,
  recipients jsonb)
RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  completed ${flyway:defaultSchema}.reminder%ROWTYPE;
  next_due date;
  next_id uuid;
BEGIN
  UPDATE ${flyway:defaultSchema}.reminder SET completed_at = pg_catalog.now()
  WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL
  RETURNING reminder.* INTO completed;
  PERFORM ${flyway:defaultSchema}.reminder_reschedule_alerts(target_reminder_id, recipients);
  IF completed.id IS NULL OR completed.recurrence IS NULL THEN
    RETURN NULL;
  END IF;
  next_due := ${flyway:defaultSchema}.reminder_next_due(completed.due_date, completed.recurrence, completer_today);
  IF next_due IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO ${flyway:defaultSchema}.reminder (list_id, section, title, notes, links, tags, priority, flagged, parent_reminder_id,
    due_date, due_time, alerts, recurrence, daily_summary, created_by_id, assignee_id, recipient, case_id, case_open,
    alerts_in_private)
  VALUES (completed.list_id, completed.section, completed.title, completed.notes, completed.links, completed.tags,
    completed.priority, completed.flagged, completed.parent_reminder_id, next_due, completed.due_time,
    ${flyway:defaultSchema}.reminder_shifted_alerts(completed.alerts, next_due - completed.due_date), completed.recurrence,
    completed.daily_summary, completed.created_by_id,
    CASE WHEN EXISTS (
      SELECT 1 FROM ${flyway:defaultSchema}.reminder_list list
      WHERE list.id = completed.list_id AND list.owner_kind = 'GROUP' AND completed.assignee_id IS NOT NULL
        AND (NOT EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member WHERE member.group_id = list.owner_id)
          OR EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
            WHERE member.group_id = list.owner_id AND member.person_id = completed.assignee_id))
    ) THEN completed.assignee_id END,
    completed.recipient, completed.case_id, completed.case_open, completed.alerts_in_private)
  RETURNING reminder.id INTO next_id;
  PERFORM ${flyway:defaultSchema}.reminder_reschedule_alerts(next_id, recipients);
  RETURN next_id;
END
$$;

-- An assigned Reminder's alert in the Group insists with the assignee: the first alert is the Group's, and each repetition
-- goes to them in private. Otherwise V14's function as it was.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_notify_due_alerts(sweep_at timestamp with time zone, max_alerts integer)
RETURNS integer
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  WITH due AS (
    SELECT alert.id, alert.reminder_id, alert.recipient_id, alert.due_at,
      alert.insist_until_confirmed,
      -- Whom the repetitions reach, in private: nobody for a Group's alert with no assignee, which never insists.
      CASE WHEN list.owner_kind = 'GROUP' AND alert.recipient_id = list.owner_id THEN reminder.assignee_id
        ELSE alert.recipient_id END AS insisted_id,
      list.owner_kind = 'GROUP' AND alert.recipient_id = list.owner_id AS for_group,
      alert.idempotency_key, alert.tenant_id, reminder.title, reminder.daily_summary, reminder.assignee_id,
      reminder.recipient, reminder.case_id, reminder.notes, reminder.application_id, reminder.due_date,
      reminder.due_time, list.name AS list_name, list.owner_id AS list_owner_id, list.owner_kind AS list_owner_kind,
      uuidv7() AS event_id
    FROM ${flyway:defaultSchema}.reminder_alert alert
    JOIN ${flyway:defaultSchema}.reminder ON reminder.id = alert.reminder_id
    JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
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
    SELECT DISTINCT ON (due.reminder_id, due.insisted_id) due.reminder_id, due.insisted_id,
      due.due_at + interval '1 day', true,
      'reminder-insist:' || due.reminder_id || ':' || due.insisted_id || ':'
        || to_char((due.due_at + interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    FROM due
    WHERE due.insist_until_confirmed AND due.insisted_id IS NOT NULL AND NOT due.daily_summary AND due.recipient IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM ${flyway:defaultSchema}.reminder_alert waiting
        WHERE waiting.reminder_id = due.reminder_id AND waiting.recipient_id = due.insisted_id
          AND waiting.notified_at IS NULL AND waiting.idempotency_key LIKE 'reminder-insist:%'
          AND waiting.id NOT IN (SELECT firing.id FROM due firing))
    ORDER BY due.reminder_id, due.insisted_id, due.due_at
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
          'idempotencyKey', due.idempotency_key,
          'reminders', COALESCE(summary.items, '[]'::jsonb), 'more', COALESCE(summary.more, 0))
        ELSE jsonb_build_object(
          'reminderId', due.reminder_id, 'recipientId', CASE WHEN NOT due.for_group THEN due.recipient_id END,
          'title', due.title,
          'dueAt', to_char(due.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
          'insistUntilConfirmed', due.insist_until_confirmed AND NOT due.for_group, 'idempotencyKey', due.idempotency_key,
          'assigneeId', due.assignee_id, 'recipient', due.recipient, 'caseId', due.case_id,
          'notes', due.notes, 'listName', due.list_name,
          'dueDate', to_char(due.due_date, 'YYYY-MM-DD'), 'dueTime', to_char(due.due_time, 'HH24:MI'),
          'groupId', CASE WHEN due.list_owner_kind = 'GROUP' THEN due.list_owner_id END) END
    )::text, sweep_at
    FROM due
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
          'title', left(item.title, 200), 'listName', item.list_name, 'groupId', item.group_id,
          'dueDate', to_char(item.due_date, 'YYYY-MM-DD'), 'dueTime', to_char(item.due_time, 'HH24:MI'),
          'caseOpen', item.case_open) ORDER BY item.rank) FILTER (WHERE item.rank <= 50) AS items,
        greatest(count(*) - 50, 0)::integer AS more
      FROM (
        SELECT pending.title, pending.due_date, pending.due_time, pending.case_open, listed.name AS list_name,
          CASE WHEN listed.owner_kind = 'GROUP' THEN listed.owner_id END AS group_id,
          row_number() OVER (ORDER BY pending.due_date NULLS LAST, pending.due_time NULLS LAST, pending.created_at,
            pending.id) AS rank
        FROM ${flyway:defaultSchema}.reminder pending
        JOIN ${flyway:defaultSchema}.reminder_list listed ON listed.id = pending.list_id
        WHERE pending.application_id = due.application_id AND pending.tenant_id = due.tenant_id
          AND pending.completed_at IS NULL AND NOT pending.daily_summary
          AND (pending.due_date IS NULL OR pending.due_date <= (due.due_at AT TIME ZONE COALESCE((
            SELECT zone.time_zone FROM ${flyway:defaultSchema}.reminder_person_zone zone
            WHERE zone.application_id = due.application_id AND zone.tenant_id = due.tenant_id
              AND zone.person_id = due.recipient_id), 'UTC'))::date)
          AND ((listed.owner_kind = 'PERSON' AND listed.owner_id = due.recipient_id)
            OR (listed.owner_kind = 'GROUP' AND pending.assignee_id = due.recipient_id AND EXISTS (
              SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
              WHERE member.application_id = due.application_id AND member.tenant_id = due.tenant_id
                AND member.group_id = listed.owner_id AND member.person_id = due.recipient_id)))
      ) item
      WHERE due.daily_summary
    ) summary ON true
    RETURNING reminder_notice.id
  )
  SELECT count(*)::integer FROM marked
$$;

-- The notice of an assignment tells the Group of the list, and whether the Reminder's alerts go in private.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_notify_assignee(target_reminder_id uuid)
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  event_id uuid := uuidv7();
  kept integer;
BEGIN
  INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
  SELECT event_id, jsonb_build_object(
    'id', event_id, 'event', 'reminder.assigned',
    'externalTenantId', reminder.tenant_id, 'sequence', NULL,
    'createdAt', to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', jsonb_build_object('reminderId', reminder.id, 'assigneeId', reminder.assignee_id,
      'assignedById', reminder.created_by_id, 'title', reminder.title, 'listName', list.name,
      'dueDate', reminder.due_date,
      'groupId', CASE WHEN list.owner_kind = 'GROUP' THEN list.owner_id END,
      'alertsInPrivate', COALESCE(reminder.alerts_in_private, false),
      'idempotencyKey', 'reminder-assigned:' || reminder.id || ':' || reminder.assignee_id))::text, pg_catalog.now()
  FROM ${flyway:defaultSchema}.reminder JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
  WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL AND reminder.assignee_id IS NOT NULL;
  GET DIAGNOSTICS kept = ROW_COUNT;
  RETURN kept > 0;
END
$$;

-- The unsent alerts of the assigned Reminders of a Group become the Group's, at the same moment; a waiting repetition
-- stays the assignee's, and so does the alert of one who has left the Group. Alerts already notified stay as they are.
UPDATE ${flyway:defaultSchema}.reminder_alert SET recipient_id = list.owner_id,
  idempotency_key = 'reminder-alert:' || reminder_alert.reminder_id || ':'
    || split_part(reminder_alert.idempotency_key, ':', 3) || ':' || list.owner_id || ':'
    || to_char(reminder_alert.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
FROM ${flyway:defaultSchema}.reminder, ${flyway:defaultSchema}.reminder_list list
WHERE reminder.id = reminder_alert.reminder_id AND list.id = reminder.list_id AND reminder_alert.notified_at IS NULL
  AND reminder_alert.idempotency_key LIKE 'reminder-alert:%' AND list.owner_kind = 'GROUP'
  AND reminder.completed_at IS NULL AND reminder.recipient IS NULL AND NOT reminder.daily_summary
  AND reminder.alerts_in_private IS NOT TRUE AND reminder_alert.recipient_id = reminder.assignee_id
  AND (NOT EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
      WHERE member.application_id = reminder.application_id AND member.tenant_id = reminder.tenant_id
        AND member.group_id = list.owner_id)
    OR EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
      WHERE member.application_id = reminder.application_id AND member.tenant_id = reminder.tenant_id
        AND member.group_id = list.owner_id AND member.person_id = reminder.assignee_id));
