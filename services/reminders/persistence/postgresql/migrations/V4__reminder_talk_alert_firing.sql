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

-- Complete one occurrence of a Reminder, as V1 did; the next occurrence keeps its assignee only while the assignee can
-- still be assigned on the list: the list is a group's, and the assignee is among the members the application told, or
-- no members were told. Otherwise the next occurrence has no assignee.
CREATE OR REPLACE FUNCTION public.reminder_complete_occurrence(target_reminder_id uuid, completer_today date,
  recipients jsonb)
RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  completed public.reminder%ROWTYPE;
  next_due date;
  next_id uuid;
BEGIN
  UPDATE public.reminder SET completed_at = pg_catalog.now()
  WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL
  RETURNING reminder.* INTO completed;
  PERFORM public.reminder_reschedule_alerts(target_reminder_id, recipients);
  IF completed.id IS NULL OR completed.recurrence IS NULL THEN
    RETURN NULL;
  END IF;
  next_due := public.reminder_next_due(completed.due_date, completed.recurrence, completer_today);
  IF next_due IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.reminder (list_id, section, title, notes, links, tags, priority, flagged, parent_reminder_id,
    due_date, due_time, alerts, recurrence, daily_summary, created_by_id, assignee_id, recipient, case_id)
  VALUES (completed.list_id, completed.section, completed.title, completed.notes, completed.links, completed.tags,
    completed.priority, completed.flagged, completed.parent_reminder_id, next_due, completed.due_time,
    public.reminder_shifted_alerts(completed.alerts, next_due - completed.due_date), completed.recurrence,
    completed.daily_summary, completed.created_by_id,
    CASE WHEN EXISTS (
      SELECT 1 FROM public.reminder_list list
      WHERE list.id = completed.list_id AND list.owner_kind = 'GROUP' AND completed.assignee_id IS NOT NULL
        AND (NOT EXISTS (SELECT 1 FROM public.reminder_group_member member WHERE member.group_id = list.owner_id)
          OR EXISTS (SELECT 1 FROM public.reminder_group_member member
            WHERE member.group_id = list.owner_id AND member.person_id = completed.assignee_id))
    ) THEN completed.assignee_id END,
    completed.recipient, completed.case_id)
  RETURNING reminder.id INTO next_id;
  PERFORM public.reminder_reschedule_alerts(next_id, recipients);
  RETURN next_id;
END
$$;
GRANT EXECUTE ON FUNCTION public.reminder_complete_occurrence(uuid, date, jsonb) TO reminders_runtime;

-- Tell the application a Reminder was assigned to someone: a notice of its own, kept to be sent like every other. The
-- service cannot know the assignee's direct conversation, so the application tells them there, or says it could not.
-- True when the notice was kept; false for a missing or completed Reminder, or one with no assignee.
CREATE OR REPLACE FUNCTION public.reminder_notify_assignee(target_reminder_id uuid)
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  event_id uuid := uuidv7();
  kept integer;
BEGIN
  INSERT INTO public.reminder_notice (id, body, next_attempt_at)
  SELECT event_id, jsonb_build_object(
    'id', event_id, 'event', 'reminder.assigned',
    'externalTenantId', reminder.tenant_id, 'sequence', NULL,
    'createdAt', to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', jsonb_build_object('reminderId', reminder.id, 'assigneeId', reminder.assignee_id,
      'assignedById', reminder.created_by_id, 'title', reminder.title, 'listName', list.name,
      'dueDate', reminder.due_date,
      'idempotencyKey', 'reminder-assigned:' || reminder.id || ':' || reminder.assignee_id))::text, pg_catalog.now()
  FROM public.reminder JOIN public.reminder_list list ON list.id = reminder.list_id
  WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL AND reminder.assignee_id IS NOT NULL;
  GET DIAGNOSTICS kept = ROW_COUNT;
  RETURN kept > 0;
END
$$;
REVOKE ALL ON FUNCTION public.reminder_notify_assignee(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reminder_notify_assignee(uuid) TO reminders_runtime;
