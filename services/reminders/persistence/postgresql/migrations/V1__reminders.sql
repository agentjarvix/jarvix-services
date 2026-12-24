-- Reminders: the lists and the reminders of a person or a group of an application's tenant.
--
-- A transaction names whom it acts for in app.application_id and app.tenant_id. Without them no row is visible. The
-- owner of a list is the application's person or group, named by its id; nothing here knows who they are, who belongs
-- to a group or in which time zone they live, so the functions that compute alerts take recipients as an argument.
-- Nothing here schedules or delivers an alert: the functions only say which alerts are due.

CREATE TABLE IF NOT EXISTS public.reminder_list (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT reminder_list_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT reminder_list_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  owner_id text NOT NULL
    CONSTRAINT reminder_list_owner_id_check CHECK (length(owner_id) BETWEEN 1 AND 200),
  owner_kind text NOT NULL CONSTRAINT reminder_list_owner_kind_check CHECK (owner_kind IN ('PERSON', 'GROUP')),
  name text NOT NULL CONSTRAINT reminder_list_name_check CHECK (btrim(name) <> ''),
  sections text[] NOT NULL DEFAULT '{}',
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT reminder_list_scope_id_key UNIQUE (application_id, tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS reminder_list_owner_name_idx
  ON public.reminder_list (application_id, tenant_id, owner_id, lower(name));

CREATE TABLE IF NOT EXISTS public.reminder (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT reminder_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT reminder_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  list_id uuid NOT NULL,
  section text CONSTRAINT reminder_section_check CHECK (section IS NULL OR btrim(section) <> ''),
  title text NOT NULL CONSTRAINT reminder_title_check CHECK (btrim(title) <> ''),
  notes text CONSTRAINT reminder_notes_check CHECK (notes IS NULL OR btrim(notes) <> ''),
  links text[] NOT NULL DEFAULT '{}',
  tags text[] NOT NULL DEFAULT '{}',
  priority text CONSTRAINT reminder_priority_check CHECK (priority IN ('LOW', 'MEDIUM', 'HIGH')),
  flagged boolean NOT NULL DEFAULT false,
  parent_reminder_id uuid,
  due_date date,
  due_time time without time zone,
  -- Alert definitions only: {kind: AT, at: local "YYYY-MM-DDTHH:mm"}, {kind: BEFORE_DUE, offsetMinutes} or
  -- {kind: WHEN_TALKING, targetPersonId | targetProviderId, targetName}, each with insistUntilConfirmed.
  alerts jsonb NOT NULL DEFAULT '[]',
  recurrence jsonb,
  daily_summary boolean NOT NULL DEFAULT false,
  assignee_id text
    CONSTRAINT reminder_assignee_id_check CHECK (length(assignee_id) BETWEEN 1 AND 200),
  -- The caller's opaque JSON object, as large as the SDK's contract allows opaque JSON (16 KiB).
  recipient jsonb CONSTRAINT reminder_recipient_size_check CHECK (octet_length(recipient::text) <= 16384),
  case_id uuid,
  completed_at timestamp with time zone,
  created_by_id text
    CONSTRAINT reminder_created_by_id_check CHECK (length(created_by_id) BETWEEN 1 AND 200),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT reminder_list_fkey FOREIGN KEY (application_id, tenant_id, list_id)
    REFERENCES public.reminder_list (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT reminder_scope_id_key UNIQUE (application_id, tenant_id, id),
  CONSTRAINT reminder_parent_fkey FOREIGN KEY (application_id, tenant_id, parent_reminder_id)
    REFERENCES public.reminder (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT reminder_due_time_date CHECK (due_time IS NULL OR due_date IS NOT NULL),
  CONSTRAINT reminder_alerts_array CHECK (jsonb_typeof(alerts) = 'array'),
  CONSTRAINT reminder_recurrence_due_check CHECK (recurrence IS NULL OR due_date IS NOT NULL),
  CONSTRAINT reminder_daily_summary_check CHECK (NOT daily_summary OR recurrence IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS reminder_open_list_idx ON public.reminder (list_id) WHERE completed_at IS NULL;
CREATE INDEX IF NOT EXISTS reminder_parent_idx ON public.reminder (parent_reminder_id);
CREATE INDEX IF NOT EXISTS reminder_assignee_idx ON public.reminder (assignee_id) WHERE assignee_id IS NOT NULL;

-- A recurrence is {frequency, interval, weekdays?, until?}; weekdays (1 Monday … 7 Sunday) only for a weekly one.
CREATE OR REPLACE FUNCTION public.reminder_recurrence_is_valid(recurrence jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT recurrence IS NULL OR (
    jsonb_typeof(recurrence) = 'object'
    AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(recurrence) AS key(name)
      WHERE key.name NOT IN ('frequency', 'interval', 'weekdays', 'until'))
    AND COALESCE(recurrence ->> 'frequency' IN ('DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'), false)
    AND jsonb_typeof(recurrence -> 'interval') = 'number'
    AND (recurrence ->> 'interval') ~ '^[1-9][0-9]{0,8}$'
    AND (NOT recurrence ? 'weekdays' OR (
      recurrence ->> 'frequency' = 'WEEKLY'
      AND jsonb_typeof(recurrence -> 'weekdays') = 'array'
      AND jsonb_array_length(recurrence -> 'weekdays') > 0
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(recurrence -> 'weekdays') AS weekday(value)
        WHERE jsonb_typeof(weekday.value) <> 'number' OR weekday.value::text !~ '^[1-7]$')))
    AND (NOT recurrence ? 'until' OR (
      jsonb_typeof(recurrence -> 'until') = 'string'
      AND (recurrence ->> 'until') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'))
  )
$$;
ALTER TABLE public.reminder ADD CONSTRAINT reminder_recurrence_check
  CHECK (public.reminder_recurrence_is_valid(recurrence));

-- The first occurrence after one due on a day, on or after a given day, so an occurrence completed late is followed
-- by one still to come; NULL once the recurrence's end is passed. A month or a year is counted from the occurrence's
-- own day, so 31 January plus one month is the last day of February.
CREATE OR REPLACE FUNCTION public.reminder_next_due(due date, recurrence jsonb, earliest date)
RETURNS date
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  frequency text := recurrence ->> 'frequency';
  step integer := (recurrence ->> 'interval')::integer;
  until_date date := (recurrence ->> 'until')::date;
  weekdays integer[];
  weekday integer;
  later_weekday integer;
  steps integer := 0;
  next_due date := due;
BEGIN
  IF due IS NULL OR recurrence IS NULL THEN
    RETURN NULL;
  END IF;
  IF recurrence ? 'weekdays' THEN
    SELECT array_agg(DISTINCT day.value::integer ORDER BY day.value::integer) INTO weekdays
    FROM jsonb_array_elements_text(recurrence -> 'weekdays') AS day(value);
  END IF;
  LOOP
    steps := steps + 1;
    IF frequency = 'DAILY' THEN
      next_due := due + steps * step;
    ELSIF frequency = 'WEEKLY' AND weekdays IS NULL THEN
      next_due := due + steps * step * 7;
    ELSIF frequency = 'WEEKLY' THEN
      -- The next listed weekday later in the same week, else the first listed weekday of the next repeated week.
      weekday := extract(isodow FROM next_due)::integer;
      SELECT min(day) INTO later_weekday FROM unnest(weekdays) AS day WHERE day > weekday;
      IF later_weekday IS NOT NULL THEN
        next_due := next_due + (later_weekday - weekday);
      ELSE
        next_due := next_due - (weekday - 1) + step * 7 + (weekdays[1] - 1);
      END IF;
    ELSIF frequency = 'MONTHLY' THEN
      next_due := (due + make_interval(months => steps * step))::date;
    ELSE
      next_due := (due + make_interval(years => steps * step))::date;
    END IF;
    IF until_date IS NOT NULL AND next_due > until_date THEN
      RETURN NULL;
    END IF;
    EXIT WHEN next_due >= earliest;
  END LOOP;
  RETURN next_due;
END
$$;

-- A Reminder's AT alerts moved by a number of days, so a new occurrence alerts as its earlier one did.
CREATE OR REPLACE FUNCTION public.reminder_shifted_alerts(alerts jsonb, days integer)
RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(jsonb_agg(
    CASE WHEN alert.value ->> 'kind' = 'AT'
      THEN jsonb_set(alert.value, '{at}', to_jsonb(to_char(
        (alert.value ->> 'at')::timestamp without time zone + make_interval(days => days), 'YYYY-MM-DD"T"HH24:MI')))
      ELSE alert.value
    END ORDER BY alert.ordinality), '[]'::jsonb)
  FROM jsonb_array_elements(alerts) WITH ORDINALITY AS alert(value, ordinality)
$$;

-- The WHEN_TALKING alerts waiting for their person, who set them. A fired alert stays fired, so an edit never fires it
-- again; a changed target is a new alert. The call that says someone talked with a target is not part of this service
-- yet: only the definitions are kept and listed.
CREATE TABLE IF NOT EXISTS public.reminder_talk_alert (
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT reminder_talk_alert_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT reminder_talk_alert_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  reminder_id uuid NOT NULL,
  alert_index integer NOT NULL,
  recipient_id text NOT NULL
    CONSTRAINT reminder_talk_alert_recipient_id_check CHECK (length(recipient_id) BETWEEN 1 AND 200),
  target_person_id text
    CONSTRAINT reminder_talk_alert_target_person_id_check CHECK (length(target_person_id) BETWEEN 1 AND 200),
  target_provider_id text
    CONSTRAINT reminder_talk_alert_target_provider_id_check CHECK (length(target_provider_id) BETWEEN 1 AND 200),
  fired_at timestamp with time zone,
  CONSTRAINT reminder_talk_alert_pkey PRIMARY KEY (reminder_id, alert_index, recipient_id),
  CONSTRAINT reminder_talk_alert_reminder_fkey FOREIGN KEY (application_id, tenant_id, reminder_id)
    REFERENCES public.reminder (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT reminder_talk_alert_one_target CHECK ((target_person_id IS NULL) <> (target_provider_id IS NULL))
);
CREATE INDEX IF NOT EXISTS reminder_talk_alert_person_idx
  ON public.reminder_talk_alert (application_id, tenant_id, target_person_id) WHERE fired_at IS NULL;
CREATE INDEX IF NOT EXISTS reminder_talk_alert_provider_idx
  ON public.reminder_talk_alert (application_id, tenant_id, target_provider_id) WHERE fired_at IS NULL;
CREATE INDEX IF NOT EXISTS reminder_talk_alert_recipient_idx ON public.reminder_talk_alert (recipient_id);

-- A Reminder's alerts as they were worked out when it was written, one row for each alert and recipient, so that a
-- sweep reads what is due by its time and needs to know no one. An alert is notified once, and its row stays.
CREATE TABLE IF NOT EXISTS public.reminder_alert (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT reminder_alert_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT reminder_alert_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  reminder_id uuid NOT NULL,
  recipient_id text NOT NULL
    CONSTRAINT reminder_alert_recipient_id_check CHECK (length(recipient_id) BETWEEN 1 AND 200),
  due_at timestamp with time zone NOT NULL,
  insist_until_confirmed boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL CONSTRAINT reminder_alert_idempotency_key_unique UNIQUE,
  notified_at timestamp with time zone,
  CONSTRAINT reminder_alert_reminder_fkey FOREIGN KEY (application_id, tenant_id, reminder_id)
    REFERENCES public.reminder (application_id, tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS reminder_alert_due_idx ON public.reminder_alert (due_at) WHERE notified_at IS NULL;
CREATE INDEX IF NOT EXISTS reminder_alert_reminder_idx ON public.reminder_alert (reminder_id);
CREATE INDEX IF NOT EXISTS reminder_alert_recipient_idx ON public.reminder_alert (recipient_id) WHERE notified_at IS NULL;

-- What the service tells the application, kept until it is delivered so a restart loses none: the event as sent, the
-- same text in every attempt, and when to try again; no next attempt once the attempts are over.
CREATE TABLE IF NOT EXISTS public.reminder_notice (
  id uuid PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT reminder_notice_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT reminder_notice_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  body text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamp with time zone,
  delivered_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reminder_notice_due_idx ON public.reminder_notice (next_attempt_at)
  WHERE delivered_at IS NULL AND next_attempt_at IS NOT NULL;

ALTER TABLE public.reminder_list ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_list FORCE ROW LEVEL SECURITY;
ALTER TABLE public.reminder ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminder FORCE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_talk_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_talk_alert FORCE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_alert FORCE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_notice ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reminder_notice FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['reminder_list', 'reminder', 'reminder_talk_alert', 'reminder_alert', 'reminder_notice'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I
      USING (application_id = nullif(current_setting(''app.application_id'', true), '''')
        AND tenant_id = nullif(current_setting(''app.tenant_id'', true), ''''))', name);
    EXECUTE format('DROP POLICY IF EXISTS owner_access ON public.%I', name);
    EXECUTE format('CREATE POLICY owner_access ON public.%I TO reminders_owner USING (true)', name);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.reminder_list, public.reminder, public.reminder_talk_alert,
  public.reminder_alert, public.reminder_notice
  TO reminders_runtime;

-- Bring a Reminder's waiting WHEN_TALKING alerts in line with its alerts: one per WHEN_TALKING alert for the person
-- who set it, none for a completed Reminder.
CREATE OR REPLACE FUNCTION public.reminder_desired_talk_alerts(target_reminder_id uuid)
RETURNS TABLE (alert_index integer, recipient_id text, target_person_id text, target_provider_id text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (alert.ordinality - 1)::integer, reminder.created_by_id,
    alert.value ->> 'targetPersonId', alert.value ->> 'targetProviderId'
  FROM public.reminder
  CROSS JOIN LATERAL jsonb_array_elements(reminder.alerts) WITH ORDINALITY AS alert(value, ordinality)
  WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL
    AND reminder.created_by_id IS NOT NULL AND alert.value ->> 'kind' = 'WHEN_TALKING'
$$;

CREATE OR REPLACE FUNCTION public.reminder_sync_talk_alerts(target_reminder_id uuid)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.reminder_talk_alert waiting
  WHERE waiting.reminder_id = target_reminder_id AND waiting.fired_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.reminder_desired_talk_alerts(target_reminder_id) desired
      WHERE desired.alert_index = waiting.alert_index AND desired.recipient_id = waiting.recipient_id
        AND desired.target_person_id IS NOT DISTINCT FROM waiting.target_person_id
        AND desired.target_provider_id IS NOT DISTINCT FROM waiting.target_provider_id);
  INSERT INTO public.reminder_talk_alert (reminder_id, alert_index, recipient_id, target_person_id,
    target_provider_id)
  SELECT target_reminder_id, desired.alert_index, desired.recipient_id, desired.target_person_id,
    desired.target_provider_id
  FROM public.reminder_desired_talk_alerts(target_reminder_id) desired
  ON CONFLICT ON CONSTRAINT reminder_talk_alert_pkey DO UPDATE
    SET target_person_id = EXCLUDED.target_person_id, target_provider_id = EXCLUDED.target_provider_id,
      fired_at = NULL
    WHERE reminder_talk_alert.target_person_id IS DISTINCT FROM EXCLUDED.target_person_id
      OR reminder_talk_alert.target_provider_id IS DISTINCT FROM EXCLUDED.target_provider_id;
END
$$;

-- The alerts a person is waiting for when talking with a target, not yet fired, with the key a delivery uses so that
-- it happens once. It changes nothing.
CREATE OR REPLACE FUNCTION public.reminder_talk_alerts_waiting(talked_person_id text, talked_provider_id text)
RETURNS TABLE (reminder_id uuid, alert_index integer, recipient_id text, idempotency_key text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT waiting.reminder_id, waiting.alert_index, waiting.recipient_id,
    'reminder-talk:' || waiting.reminder_id || ':' || waiting.alert_index || ':' || waiting.recipient_id || ':'
      || COALESCE(waiting.target_person_id, waiting.target_provider_id)
  FROM public.reminder_talk_alert waiting
  WHERE waiting.fired_at IS NULL
    AND ((talked_person_id IS NOT NULL AND waiting.target_person_id = talked_person_id)
      OR (talked_provider_id IS NOT NULL AND waiting.target_provider_id = talked_provider_id))
  ORDER BY waiting.reminder_id, waiting.alert_index, waiting.recipient_id
$$;

-- The alerts of one open Reminder, given whom the application says it reaches: one per alert and recipient, at the
-- alert's moment in that recipient's time zone. recipients is a list of {ownerId, recipientId, timeZone}; a Reminder
-- reaches the recipients of its list's owner, or only its assignee when it has one. An alert before a due date with no
-- time falls at 9:00 on the day it falls on. A completed Reminder has none.
CREATE OR REPLACE FUNCTION public.reminder_scheduled_alerts(target_reminder_id uuid, recipients jsonb)
RETURNS TABLE (recipient_id text, due_at timestamp with time zone, insist_until_confirmed boolean,
  idempotency_key text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH target AS (
    SELECT reminder.id, reminder.alerts, reminder.due_date, reminder.due_time, reminder.assignee_id,
      list.owner_id
    FROM public.reminder JOIN public.reminder_list list ON list.id = reminder.list_id
    WHERE reminder.id = target_reminder_id AND reminder.completed_at IS NULL
  ), recipient AS (
    SELECT item."recipientId" AS id, item."timeZone" AS time_zone
    FROM target
    JOIN jsonb_to_recordset(recipients) AS item("ownerId" text, "recipientId" text, "timeZone" text)
      ON item."ownerId" = target.owner_id
    WHERE target.assignee_id IS NULL OR item."recipientId" = target.assignee_id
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

-- Schedule a Reminder's alerts still to come for the recipients the caller names; an alert already notified stays so.
CREATE OR REPLACE FUNCTION public.reminder_schedule_alerts(target_reminder_id uuid, recipients jsonb)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.reminder_alert (reminder_id, recipient_id, due_at, insist_until_confirmed, idempotency_key)
  SELECT target_reminder_id, alert.recipient_id, alert.due_at, alert.insist_until_confirmed, alert.idempotency_key
  FROM public.reminder_scheduled_alerts(target_reminder_id, recipients) alert
  WHERE alert.due_at > pg_catalog.now()
  ON CONFLICT ON CONSTRAINT reminder_alert_idempotency_key_unique DO NOTHING;
$$;

-- Bring a Reminder's alert rows in line with its due date, alerts and recipients: the alerts still due stay as they are,
-- the unsent ones that are no longer due go, and an alert due again after an edit was undone is scheduled again. Only
-- an alert still to come is scheduled, so a past one is never sent late; one already notified stays notified.
CREATE OR REPLACE FUNCTION public.reminder_reschedule_alerts(target_reminder_id uuid, recipients jsonb)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.reminder_alert
  WHERE reminder_alert.reminder_id = target_reminder_id AND reminder_alert.notified_at IS NULL
    AND reminder_alert.idempotency_key NOT IN (
      SELECT alert.idempotency_key FROM public.reminder_scheduled_alerts(target_reminder_id, recipients) alert);
  PERFORM public.reminder_schedule_alerts(target_reminder_id, recipients);
  PERFORM public.reminder_sync_talk_alerts(target_reminder_id);
END
$$;

-- A person's time zone changed: their unsent alerts are worked out again with the recipients the caller names now.
CREATE OR REPLACE FUNCTION public.reminder_reschedule_recipient(changed_recipient_id text, recipients jsonb)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target uuid;
  rescheduled integer := 0;
BEGIN
  FOR target IN SELECT DISTINCT reminder_alert.reminder_id FROM public.reminder_alert
    WHERE reminder_alert.recipient_id = changed_recipient_id AND reminder_alert.notified_at IS NULL
  LOOP
    PERFORM public.reminder_reschedule_alerts(target, recipients);
    rescheduled := rescheduled + 1;
  END LOOP;
  RETURN rescheduled;
END
$$;

-- The application and the tenant of every unsent alert and every undelivered notice that is due, for a sweep that starts
-- from nobody. It reads past the isolation of tenants and gives back nothing but their ids.
CREATE OR REPLACE FUNCTION public.reminder_scopes_due(sweep_at timestamp with time zone)
RETURNS TABLE (application_id text, tenant_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT reminder_alert.application_id, reminder_alert.tenant_id FROM public.reminder_alert
  WHERE reminder_alert.notified_at IS NULL AND reminder_alert.due_at <= sweep_at
  UNION
  SELECT reminder_notice.application_id, reminder_notice.tenant_id FROM public.reminder_notice
  WHERE reminder_notice.delivered_at IS NULL AND reminder_notice.next_attempt_at <= sweep_at
$$;
REVOKE ALL ON FUNCTION public.reminder_scopes_due(timestamp with time zone) FROM PUBLIC;

-- Tell the application of the alerts due at a time: each is marked notified and its notice is kept, as one change, so
-- a restart neither loses nor repeats it. A daily summary's alert is its own event. It returns how many it notified.
CREATE OR REPLACE FUNCTION public.reminder_notify_due_alerts(sweep_at timestamp with time zone, max_alerts integer)
RETURNS integer
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  WITH due AS (
    SELECT alert.id, alert.reminder_id, alert.recipient_id, alert.due_at, alert.insist_until_confirmed,
      alert.idempotency_key, alert.tenant_id, reminder.title, reminder.daily_summary, reminder.assignee_id,
      reminder.recipient, reminder.case_id, uuidv7() AS event_id
    FROM public.reminder_alert alert
    JOIN public.reminder ON reminder.id = alert.reminder_id
    WHERE alert.notified_at IS NULL AND alert.due_at <= sweep_at
    ORDER BY alert.due_at, alert.id
    LIMIT max_alerts
    FOR UPDATE OF alert SKIP LOCKED
  ), marked AS (
    UPDATE public.reminder_alert SET notified_at = sweep_at
    FROM due WHERE reminder_alert.id = due.id
    RETURNING reminder_alert.id
  ), kept AS (
    INSERT INTO public.reminder_notice (id, body, next_attempt_at)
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
          'assigneeId', due.assignee_id, 'recipient', due.recipient, 'caseId', due.case_id) END
    )::text, sweep_at
    FROM due
    RETURNING reminder_notice.id
  )
  SELECT count(*)::integer FROM marked
$$;

-- Offer a pending item to the sender of an input of a group: a notice to the application, which asks the sender in their
-- own conversation whether to keep it. A burst's inputs arrive one at a time: while the sender's offer for that group is
-- still to be delivered, a later input rewrites it instead of offering again; once delivered it never changes and a
-- later input offers anew; an input already offered offers nothing more. Always true: the application decides whether
-- the sender can be asked.
CREATE OR REPLACE FUNCTION public.reminder_offer(sender_id text, offered_group_id text, source_message_id text,
  offered_title text, offered_status text, offered_list_name text)
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  event_id uuid := uuidv7();
  offered jsonb := jsonb_build_object('title', btrim(offered_title), 'status', NULLIF(btrim(offered_status), ''),
    'listName', btrim(offered_list_name));
BEGIN
  -- One offer at a time per sender and group, so two inputs of a burst never both find none and offer twice.
  PERFORM pg_advisory_xact_lock(hashtextextended('reminder-offer:' || current_setting('app.application_id', true)
    || ':' || current_setting('app.tenant_id', true) || ':' || sender_id || ':' || offered_group_id, 0));
  IF EXISTS (SELECT 1 FROM public.reminder_notice WHERE body::jsonb ->> 'event' = 'reminder.offered'
    AND body::jsonb -> 'payload' ->> 'sourceMessageId' = source_message_id)
  THEN
    RETURN true;
  END IF;
  UPDATE public.reminder_notice
  SET body = jsonb_set(body::jsonb, '{payload}', (body::jsonb -> 'payload') || offered)::text
  WHERE delivered_at IS NULL AND body::jsonb ->> 'event' = 'reminder.offered'
    AND body::jsonb -> 'payload' ->> 'senderId' = sender_id
    AND body::jsonb -> 'payload' ->> 'groupId' = offered_group_id;
  IF FOUND THEN
    RETURN true;
  END IF;
  INSERT INTO public.reminder_notice (id, body, next_attempt_at)
  VALUES (event_id, jsonb_build_object(
    'id', event_id, 'event', 'reminder.offered',
    'externalTenantId', current_setting('app.tenant_id', true), 'sequence', NULL,
    'createdAt', to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', offered || jsonb_build_object('senderId', sender_id, 'groupId', offered_group_id,
      'sourceMessageId', source_message_id))::text, pg_catalog.now());
  RETURN true;
END
$$;

-- Complete a Reminder. Completing a recurring one keeps it as the done occurrence and creates the next, returning its
-- id; completing it again changes nothing. The next occurrence is the first one on or after the completer's today,
-- which the application gives as a date in the completer's time zone. Its assignee is kept.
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
    completed.daily_summary, completed.created_by_id, completed.assignee_id, completed.recipient, completed.case_id)
  RETURNING reminder.id INTO next_id;
  PERFORM public.reminder_reschedule_alerts(next_id, recipients);
  RETURN next_id;
END
$$;

-- Move a daily summary to its next day once an alert of its current day was delivered or dropped, so a day that could
-- not be sent does not stop the days after it. Only an alert of the summary's current day moves it: the application
-- gives that alert's idempotency key, so a redelivery, or another recipient's alert for the same day, does not move it
-- again. A summary whose recurrence has ended is completed. It returns whether it moved or ended the summary.
CREATE OR REPLACE FUNCTION public.reminder_advance_daily_summary(target_reminder_id uuid, ended_idempotency_key text,
  recipients jsonb, recipient_today date)
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  summary public.reminder%ROWTYPE;
  next_due date;
BEGIN
  SELECT * INTO summary FROM public.reminder
  WHERE reminder.id = target_reminder_id AND reminder.daily_summary AND reminder.completed_at IS NULL
  FOR UPDATE;
  IF summary.id IS NULL OR ended_idempotency_key NOT IN (
    SELECT alert.idempotency_key FROM public.reminder_scheduled_alerts(summary.id, recipients) alert)
  THEN
    RETURN false;
  END IF;
  next_due := public.reminder_next_due(summary.due_date, summary.recurrence,
    COALESCE(recipient_today, summary.due_date + 1));
  IF next_due IS NULL THEN
    UPDATE public.reminder SET completed_at = pg_catalog.now() WHERE reminder.id = summary.id;
    PERFORM public.reminder_reschedule_alerts(summary.id, recipients);
    RETURN true;
  END IF;
  UPDATE public.reminder
  SET due_date = next_due, alerts = public.reminder_shifted_alerts(summary.alerts, next_due - summary.due_date)
  WHERE reminder.id = summary.id;
  PERFORM public.reminder_reschedule_alerts(summary.id, recipients);
  RETURN true;
END
$$;

-- Erase a person: the lists they own go with their reminders, they stop being the assignee anywhere, and the
-- WHEN_TALKING alerts they set, or that wait for them, go. It returns how many lists went.
CREATE OR REPLACE FUNCTION public.reminder_erase_person(erased_person_id text)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lists integer;
BEGIN
  DELETE FROM public.reminder_talk_alert
  WHERE recipient_id = erased_person_id OR target_person_id = erased_person_id;
  DELETE FROM public.reminder_alert WHERE recipient_id = erased_person_id AND notified_at IS NULL;
  DELETE FROM public.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'recipientId' = erased_person_id;
  UPDATE public.reminder SET assignee_id = NULL WHERE assignee_id = erased_person_id;
  UPDATE public.reminder
  SET alerts = COALESCE((SELECT jsonb_agg(alert.value ORDER BY alert.ordinality)
      FROM jsonb_array_elements(reminder.alerts) WITH ORDINALITY AS alert(value, ordinality)
      WHERE NOT (alert.value ->> 'kind' = 'WHEN_TALKING'
        AND (reminder.created_by_id = erased_person_id OR alert.value ->> 'targetPersonId' = erased_person_id))),
    '[]'::jsonb)
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(reminder.alerts) AS alert(value)
    WHERE alert.value ->> 'kind' = 'WHEN_TALKING'
      AND (reminder.created_by_id = erased_person_id OR alert.value ->> 'targetPersonId' = erased_person_id));
  UPDATE public.reminder SET created_by_id = NULL WHERE created_by_id = erased_person_id;
  DELETE FROM public.reminder_list WHERE owner_kind = 'PERSON' AND owner_id = erased_person_id;
  GET DIAGNOSTICS lists = ROW_COUNT;
  RETURN lists;
END
$$;

GRANT EXECUTE ON FUNCTION public.reminder_recurrence_is_valid(jsonb), public.reminder_next_due(date, jsonb, date),
  public.reminder_shifted_alerts(jsonb, integer), public.reminder_desired_talk_alerts(uuid),
  public.reminder_sync_talk_alerts(uuid), public.reminder_talk_alerts_waiting(text, text),
  public.reminder_scheduled_alerts(uuid, jsonb), public.reminder_schedule_alerts(uuid, jsonb),
  public.reminder_reschedule_alerts(uuid, jsonb), public.reminder_reschedule_recipient(text, jsonb),
  public.reminder_scopes_due(timestamp with time zone), public.reminder_offer(text, text, text, text, text, text), public.reminder_notify_due_alerts(timestamp with time zone, integer), public.reminder_complete_occurrence(uuid, date, jsonb),
  public.reminder_advance_daily_summary(uuid, text, jsonb, date), public.reminder_erase_person(text)
  TO reminders_runtime;
