-- A task that people agreed on in a Group is kept as a proposal until someone there says yes to it. The Group is asked once,
-- when its conversation settles. A proposal has no alerts and is in no list or summary.

-- When it was heard, and when the Group was asked about it. Both null on an ordinary Reminder, as after a yes.
ALTER TABLE ${flyway:defaultSchema}.reminder ADD COLUMN IF NOT EXISTS proposed_at timestamp with time zone;
ALTER TABLE ${flyway:defaultSchema}.reminder ADD COLUMN IF NOT EXISTS proposal_asked_at timestamp with time zone;
ALTER TABLE ${flyway:defaultSchema}.reminder DROP CONSTRAINT IF EXISTS reminder_proposal_check;
ALTER TABLE ${flyway:defaultSchema}.reminder ADD CONSTRAINT reminder_proposal_check
  CHECK ((proposal_asked_at IS NULL OR proposed_at IS NOT NULL) AND (completed_at IS NULL OR proposed_at IS NULL));
CREATE INDEX IF NOT EXISTS reminder_proposed_idx ON ${flyway:defaultSchema}.reminder (proposed_at) WHERE proposed_at IS NOT NULL;

-- V15's function: a proposal has no alerts.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_scheduled_alerts(target_reminder_id uuid, recipients jsonb)
RETURNS TABLE (recipient_id text, due_at timestamp with time zone, insist_until_confirmed boolean,
  idempotency_key text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH target AS (
    SELECT reminder.id, reminder.alerts, reminder.due_date, reminder.due_time, reminder.assignee_id,
      reminder.recipient, reminder.created_by_id, reminder.daily_summary, reminder.alerts_in_private,
      reminder.application_id, reminder.tenant_id, list.owner_id, list.owner_kind
    FROM ${flyway:defaultSchema}.reminder JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
    WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL AND reminder.proposed_at IS NULL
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

-- V1's function: a proposal waits for nobody's talk.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_desired_talk_alerts(target_reminder_id uuid)
RETURNS TABLE (alert_index integer, recipient_id text, target_person_id text, target_provider_id text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (alert.ordinality - 1)::integer, reminder.created_by_id,
    alert.value ->> 'targetPersonId', alert.value ->> 'targetProviderId'
  FROM ${flyway:defaultSchema}.reminder
  CROSS JOIN LATERAL jsonb_array_elements(reminder.alerts) WITH ORDINALITY AS alert(value, ordinality)
  WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL AND reminder.proposed_at IS NULL
    AND reminder.created_by_id IS NOT NULL AND alert.value ->> 'kind' = 'WHEN_TALKING'
$$;

-- V15's function: a daily summary leaves the proposals out.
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

-- V16's function, with the tenants that have a proposal to delete.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_scopes_due(sweep_at timestamp with time zone)
RETURNS TABLE (application_id text, tenant_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT reminder_alert.application_id, reminder_alert.tenant_id FROM ${flyway:defaultSchema}.reminder_alert
  WHERE reminder_alert.notified_at IS NULL AND reminder_alert.due_at <= sweep_at
  UNION
  SELECT reminder_notice.application_id, reminder_notice.tenant_id FROM ${flyway:defaultSchema}.reminder_notice
  WHERE reminder_notice.delivered_at IS NULL AND reminder_notice.next_attempt_at <= sweep_at
  UNION
  SELECT routine.application_id, routine.tenant_id FROM ${flyway:defaultSchema}.routine
  WHERE (routine.paused_at IS NULL AND routine.next_run_at <= sweep_at) OR routine.run_until <= sweep_at
  UNION
  SELECT reminder.application_id, reminder.tenant_id FROM ${flyway:defaultSchema}.reminder
  WHERE reminder.proposed_at IS NOT NULL AND (reminder.proposal_asked_at <= sweep_at - interval '24 hours'
    OR (reminder.proposal_asked_at IS NULL AND reminder.proposed_at <= sweep_at - interval '48 hours'))
$$;

-- Keep the notice that a task was heard, so that the application asks the Group when its conversation settles.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_tell_proposed(target_reminder_id uuid)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  event_id uuid := uuidv7();
BEGIN
  INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
  SELECT event_id, jsonb_build_object(
    'id', event_id, 'event', 'reminder.proposed',
    'externalTenantId', reminder.tenant_id, 'sequence', NULL,
    'createdAt', to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', jsonb_build_object('reminderId', reminder.id, 'groupId', list.owner_id,
      'idempotencyKey', 'reminder-proposed:' || reminder.id))::text, pg_catalog.now()
  FROM ${flyway:defaultSchema}.reminder JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
  WHERE reminder.id = target_reminder_id AND reminder.proposed_at IS NOT NULL AND list.owner_kind = 'GROUP';
END
$$;

-- Mark as asked at a moment the proposals of a Group heard by then and not asked yet, and return every one asked at that
-- moment: asking again with the same moment returns the same ones and takes in none heard since.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_ask_proposals(asked_group_id text, asked_at timestamp with time zone)
RETURNS SETOF uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE ${flyway:defaultSchema}.reminder SET proposal_asked_at = asked_at
  FROM ${flyway:defaultSchema}.reminder_list list
  WHERE list.id = reminder.list_id AND list.owner_kind = 'GROUP' AND list.owner_id = asked_group_id
    AND reminder.proposed_at <= asked_at AND reminder.proposal_asked_at IS NULL;
  RETURN QUERY SELECT reminder.id FROM ${flyway:defaultSchema}.reminder
    JOIN ${flyway:defaultSchema}.reminder_list list ON list.id = reminder.list_id
    WHERE list.owner_kind = 'GROUP' AND list.owner_id = asked_group_id AND reminder.proposal_asked_at = asked_at;
END
$$;

-- The yes: these proposals of the owners become ordinary Reminders, with the alerts still to come. It returns the ones
-- that were still waiting.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_accept_proposals(accepted_ids uuid[], owner_ids text[], recipients jsonb)
RETURNS SETOF uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target uuid;
BEGIN
  FOR target IN
    UPDATE ${flyway:defaultSchema}.reminder SET proposed_at = NULL, proposal_asked_at = NULL
    FROM ${flyway:defaultSchema}.reminder_list list
    WHERE list.id = reminder.list_id AND list.owner_id = ANY(owner_ids) AND reminder.id = ANY(accepted_ids)
      AND reminder.proposed_at IS NOT NULL
    RETURNING reminder.id
  LOOP
    PERFORM ${flyway:defaultSchema}.reminder_reschedule_alerts(target, recipients);
    RETURN NEXT target;
  END LOOP;
END
$$;

-- Delete the proposals that nobody answered within 24 hours of the question, and the ones never asked within 48 hours.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_drop_proposals(sweep_at timestamp with time zone)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  DELETE FROM ${flyway:defaultSchema}.reminder
  WHERE reminder.proposed_at IS NOT NULL AND (reminder.proposal_asked_at <= sweep_at - interval '24 hours'
    OR (reminder.proposal_asked_at IS NULL AND reminder.proposed_at <= sweep_at - interval '48 hours'))
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_tell_proposed(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_tell_proposed(uuid) TO reminders_runtime;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_ask_proposals(text, timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_ask_proposals(text, timestamp with time zone) TO reminders_runtime;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_accept_proposals(uuid[], text[], jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_accept_proposals(uuid[], text[], jsonb) TO reminders_runtime;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_drop_proposals(timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_drop_proposals(timestamp with time zone) TO reminders_runtime;
