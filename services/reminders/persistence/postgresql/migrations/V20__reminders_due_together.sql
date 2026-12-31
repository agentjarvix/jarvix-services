-- The alerts of one person, or of one Group, due in the same minute go in one notice that lists them, so the application
-- sends one message. One alone is told as before.

-- V19's function, with one notice for each recipient and minute.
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
      reminder.created_by_id,
      reminder.due_time, list.name AS list_name, list.owner_id AS list_owner_id, list.owner_kind AS list_owner_kind,
      date_trunc('minute', alert.due_at, 'UTC') AS due_minute,
      -- A daily summary, and an alert written to someone outside, never go together with another.
      CASE WHEN reminder.daily_summary OR reminder.recipient IS NOT NULL THEN alert.id END AS alone_id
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
  ), told AS (
    -- A Reminder is listed once, even when two of its alerts fall in the same minute.
    SELECT DISTINCT ON (due.tenant_id, due.recipient_id, due.for_group, due.due_minute, due.alone_id, due.reminder_id) due.*
    FROM due
    ORDER BY due.tenant_id, due.recipient_id, due.for_group, due.due_minute, due.alone_id, due.reminder_id,
      due.insist_until_confirmed DESC, due.due_at, due.id
  ), written AS (
    SELECT told.id, told.tenant_id, told.recipient_id, told.for_group, told.due_minute, told.alone_id, told.due_at,
      told.daily_summary,
      CASE WHEN told.daily_summary THEN jsonb_build_object(
        'reminderId', told.reminder_id, 'recipientId', told.recipient_id,
        'dueAt', to_char(told.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'idempotencyKey', told.idempotency_key,
        'reminders', COALESCE(summary.items, '[]'::jsonb), 'more', COALESCE(summary.more, 0))
      ELSE jsonb_build_object(
        'reminderId', told.reminder_id, 'recipientId', CASE WHEN NOT told.for_group THEN told.recipient_id END,
        'title', told.title,
        'dueAt', to_char(told.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'insistUntilConfirmed', told.insist_until_confirmed AND NOT told.for_group, 'idempotencyKey', told.idempotency_key,
        'assigneeId', told.assignee_id, 'recipient', told.recipient, 'caseId', told.case_id,
        'notes', told.notes, 'listName', told.list_name,
        'dueDate', to_char(told.due_date, 'YYYY-MM-DD'), 'dueTime', to_char(told.due_time, 'HH24:MI'),
        'groupId', CASE WHEN told.list_owner_kind = 'GROUP' THEN told.list_owner_id END,
        'createdById', CASE WHEN told.for_group AND told.assignee_id IS NULL THEN told.created_by_id END) END AS payload
    FROM told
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
        WHERE pending.application_id = told.application_id AND pending.tenant_id = told.tenant_id
          AND pending.completed_at IS NULL AND pending.proposed_at IS NULL AND NOT pending.daily_summary
          AND (pending.due_date IS NULL OR pending.due_date <= (told.due_at AT TIME ZONE COALESCE((
            SELECT zone.time_zone FROM ${flyway:defaultSchema}.reminder_person_zone zone
            WHERE zone.application_id = told.application_id AND zone.tenant_id = told.tenant_id
              AND zone.person_id = told.recipient_id), 'UTC'))::date)
          AND ((listed.owner_kind = 'PERSON' AND listed.owner_id = told.recipient_id)
            OR (listed.owner_kind = 'GROUP' AND pending.assignee_id = told.recipient_id AND EXISTS (
              SELECT 1 FROM ${flyway:defaultSchema}.reminder_group_member member
              WHERE member.application_id = told.application_id AND member.tenant_id = told.tenant_id
                AND member.group_id = listed.owner_id AND member.person_id = told.recipient_id)))
      ) item
      WHERE told.daily_summary
    ) summary ON true
  ), gathered AS (
    SELECT uuidv7() AS event_id, written.tenant_id, written.recipient_id, written.for_group,
      bool_or(written.daily_summary) AS daily_summary,
      jsonb_agg(written.payload ORDER BY written.due_at, written.id) AS reminders
    FROM written
    GROUP BY written.tenant_id, written.recipient_id, written.for_group, written.due_minute, written.alone_id
  ), kept AS (
    INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
    SELECT gathered.event_id, jsonb_build_object(
      'id', gathered.event_id,
      'event', CASE WHEN gathered.daily_summary THEN 'reminder.daily_summary_due'
        WHEN jsonb_array_length(gathered.reminders) = 1 THEN 'reminder.due'
        ELSE 'reminder.due_together' END,
      'externalTenantId', gathered.tenant_id,
      'sequence', NULL,
      'createdAt', to_char(sweep_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'payload', CASE WHEN jsonb_array_length(gathered.reminders) = 1 THEN gathered.reminders -> 0
        ELSE jsonb_build_object(
          'recipientId', CASE WHEN NOT gathered.for_group THEN gathered.recipient_id END,
          'groupId', CASE WHEN gathered.for_group THEN gathered.recipient_id END,
          -- The notice's own, so it stays the same whatever leaves the list before it is delivered.
          'idempotencyKey', 'reminder-together:' || gathered.event_id,
          'reminders', gathered.reminders) END
    )::text, sweep_at
    FROM gathered
    RETURNING reminder_notice.id
  )
  SELECT count(*)::integer FROM marked
$$;

-- V16's function: the Reminders of an erased Group also leave the notices, not yet delivered, that list them with others.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_erase_group(erased_group_id text)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lists integer;
BEGIN
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'routineId' IN (
    SELECT routine.id::text FROM ${flyway:defaultSchema}.routine
    WHERE routine.owner_kind = 'GROUP' AND routine.owner_id = erased_group_id);
  DELETE FROM ${flyway:defaultSchema}.routine WHERE owner_kind = 'GROUP' AND owner_id = erased_group_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'reminderId' IN (
    SELECT reminder.id::text FROM ${flyway:defaultSchema}.reminder
    JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
    WHERE list.owner_kind = 'GROUP' AND list.owner_id = erased_group_id);
  UPDATE ${flyway:defaultSchema}.reminder_notice
  SET body = jsonb_set(body::jsonb, '{payload,reminders}', COALESCE((
    SELECT jsonb_agg(item.value ORDER BY item.ordinality)
    FROM jsonb_array_elements(body::jsonb -> 'payload' -> 'reminders') WITH ORDINALITY AS item(value, ordinality)
    WHERE item.value ->> 'groupId' IS DISTINCT FROM erased_group_id), '[]'::jsonb))::text
  WHERE delivered_at IS NULL AND body::jsonb ->> 'event' = 'reminder.due_together'
    AND body::jsonb -> 'payload' -> 'reminders' @> jsonb_build_array(jsonb_build_object('groupId', erased_group_id));
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb ->> 'event' = 'reminder.due_together'
    AND body::jsonb -> 'payload' -> 'reminders' = '[]'::jsonb;
  DELETE FROM ${flyway:defaultSchema}.reminder_group_member WHERE group_id = erased_group_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_list WHERE owner_kind = 'GROUP' AND owner_id = erased_group_id;
  GET DIAGNOSTICS lists = ROW_COUNT;
  RETURN lists;
END
$$;
