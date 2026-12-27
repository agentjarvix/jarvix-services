-- Whether the work of a Reminder's case is still going on, kept next to the link and never erased with it: work that
-- closes without being resolved can be reopened, and resolving it then completes the Reminder.
ALTER TABLE public.reminder ADD COLUMN IF NOT EXISTS case_open boolean NOT NULL DEFAULT false;

-- The next occurrence of a recurring Reminder keeps the link and whether its work is going on.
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
    due_date, due_time, alerts, recurrence, daily_summary, created_by_id, assignee_id, recipient, case_id, case_open)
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
    completed.recipient, completed.case_id, completed.case_open)
  RETURNING reminder.id INTO next_id;
  PERFORM public.reminder_reschedule_alerts(next_id, recipients);
  RETURN next_id;
END
$$;
GRANT EXECUTE ON FUNCTION public.reminder_complete_occurrence(uuid, date, jsonb) TO reminders_runtime;
