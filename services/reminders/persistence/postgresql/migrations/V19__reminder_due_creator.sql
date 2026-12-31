-- A Group's alert for a Reminder with no assignee names who created it, so the application tells them in private: the
-- Group is never asked who should do it, and nobody is left without being told.

-- V17's function, with the creator of a Group's alert that has no assignee.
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
          'groupId', CASE WHEN due.list_owner_kind = 'GROUP' THEN due.list_owner_id END,
          'createdById', CASE WHEN due.for_group AND due.assignee_id IS NULL THEN due.created_by_id END) END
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
          AND pending.completed_at IS NULL AND pending.proposed_at IS NULL AND NOT pending.daily_summary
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
