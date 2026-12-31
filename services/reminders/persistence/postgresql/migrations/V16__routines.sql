-- Routines: at a set time, the application does a piece of work by itself and sends the result. A routine is a record of its
-- own, on the same schedule, zones and notices as the Reminders. The service says that a run is due and keeps what came of
-- it; the application does the work.

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.routine (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT routine_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT routine_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  owner_id text NOT NULL CONSTRAINT routine_owner_id_check CHECK (length(owner_id) BETWEEN 1 AND 200),
  owner_kind text NOT NULL CONSTRAINT routine_owner_kind_check CHECK (owner_kind IN ('PERSON', 'GROUP')),
  -- On whose behalf it runs; null once they are erased, and then it is paused.
  created_by_id text CONSTRAINT routine_created_by_id_check CHECK (length(created_by_id) BETWEEN 1 AND 200),
  name text NOT NULL CONSTRAINT routine_name_check CHECK (btrim(name) <> '' AND length(name) <= 200),
  instructions text NOT NULL
    CONSTRAINT routine_instructions_check CHECK (btrim(instructions) <> '' AND length(instructions) <= 4000),
  starts_on date NOT NULL,
  run_time time without time zone NOT NULL,
  recurrence jsonb NOT NULL
    CONSTRAINT routine_recurrence_check CHECK (${flyway:defaultSchema}.reminder_recurrence_is_valid(recurrence)),
  -- The latest zone kept of who created it: the starting day and the time are read in it.
  time_zone text NOT NULL CONSTRAINT routine_time_zone_check CHECK (btrim(time_zone) <> ''),
  -- Null once its recurrence has ended.
  next_run_at timestamp with time zone,
  -- True when the results of a Group's routine go in private to who created it. Null when they go to the Group.
  results_in_private boolean,
  paused_at timestamp with time zone,
  pause_reason text CONSTRAINT routine_pause_reason_check CHECK (pause_reason IN ('ASKED', 'FAILURES', 'CREATOR_LEFT')),
  -- The run that is going on, and when it is given up if nothing came of it.
  run_id uuid,
  run_until timestamp with time zone,
  -- What the last run kept for the next one to compare with.
  last_result text CONSTRAINT routine_last_result_check CHECK (length(last_result) <= 4000),
  last_run_at timestamp with time zone,
  last_outcome text CONSTRAINT routine_last_outcome_check CHECK (last_outcome IN ('CHANGED', 'UNCHANGED', 'FAILED')),
  failures integer NOT NULL DEFAULT 0 CONSTRAINT routine_failures_check CHECK (failures >= 0),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT routine_pause_check CHECK ((paused_at IS NULL) = (pause_reason IS NULL)),
  CONSTRAINT routine_run_check CHECK ((run_id IS NULL) = (run_until IS NULL))
);
CREATE INDEX IF NOT EXISTS routine_owner_idx ON ${flyway:defaultSchema}.routine (application_id, tenant_id, owner_id);
CREATE INDEX IF NOT EXISTS routine_due_idx ON ${flyway:defaultSchema}.routine (next_run_at) WHERE paused_at IS NULL AND next_run_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS routine_run_until_idx ON ${flyway:defaultSchema}.routine (run_until) WHERE run_until IS NOT NULL;

ALTER TABLE ${flyway:defaultSchema}.routine ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.routine FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ${flyway:defaultSchema}.routine;
CREATE POLICY tenant_isolation ON ${flyway:defaultSchema}.routine
  USING (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));
DROP POLICY IF EXISTS owner_access ON ${flyway:defaultSchema}.routine;
CREATE POLICY owner_access ON ${flyway:defaultSchema}.routine TO reminders_owner USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.routine TO reminders_runtime;

-- The first moment after `after` when a routine runs, or null when its recurrence has ended. Each one is counted from the
-- starting day, so a monthly one of the 31st comes back to the 31st after a shorter month.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_next_run(starts_on date, run_time time without time zone, recurrence jsonb,
  zone text, after timestamp with time zone)
RETURNS timestamp with time zone
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  today date := (after AT TIME ZONE zone)::date;
  candidate date := starts_on;
BEGIN
  IF (recurrence ->> 'until')::date < starts_on THEN
    RETURN NULL;
  END IF;
  IF (recurrence ? 'weekdays' AND NOT recurrence -> 'weekdays' @> to_jsonb(extract(isodow FROM starts_on)::integer))
    OR (starts_on + run_time) AT TIME ZONE zone <= after THEN
    candidate := ${flyway:defaultSchema}.reminder_next_due(starts_on, recurrence, today);
    IF (candidate + run_time) AT TIME ZONE zone <= after THEN
      candidate := ${flyway:defaultSchema}.reminder_next_due(starts_on, recurrence, today + 1);
    END IF;
  END IF;
  RETURN (candidate + run_time) AT TIME ZONE zone;
END
$$;

-- Keep the notice that a routine changed, for whom its results reach, or, for what a person did, for the owner: the
-- application tells who did it, or why it stopped.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_tell(target_id uuid, action text, by_id text, told_at timestamp with time zone)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
  SELECT event.id, jsonb_build_object('id', event.id, 'event', 'routine.changed',
    'externalTenantId', routine.tenant_id, 'sequence', NULL,
    'createdAt', to_char(told_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', jsonb_build_object('routineId', routine.id, 'name', routine.name, 'action', action, 'byId', by_id,
      'pauseReason', CASE WHEN action = 'PAUSED' THEN routine.pause_reason END,
      'recipientId', CASE WHEN routine.owner_kind = 'PERSON' THEN routine.owner_id
        WHEN by_id IS NULL AND routine.results_in_private THEN routine.created_by_id END,
      'groupId', CASE WHEN routine.owner_kind = 'GROUP' THEN routine.owner_id END,
      'idempotencyKey', 'routine-changed:' || event.id))::text, told_at
  FROM ${flyway:defaultSchema}.routine CROSS JOIN (SELECT uuidv7() AS id) event
  WHERE routine.id = target_id
$$;

-- Pause a routine that has to stop by itself, and tell of it. One already paused stays as it is.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_pause(target_id uuid, at timestamp with time zone, reason text)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE ${flyway:defaultSchema}.routine SET paused_at = at, pause_reason = reason
  WHERE routine.id = target_id AND routine.paused_at IS NULL;
  IF FOUND THEN
    PERFORM ${flyway:defaultSchema}.routine_tell(target_id, 'PAUSED', NULL, at);
  END IF;
END
$$;

-- Open a run and keep its notice, unless one is going on: two runs of a routine never happen at once. The application has
-- two hours for the work; an hour later, a run with no answer is given up.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_open_run(target_id uuid, due_at timestamp with time zone,
  opened_at timestamp with time zone)
RETURNS uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  opened ${flyway:defaultSchema}.routine%ROWTYPE;
  event_id uuid := uuidv7();
BEGIN
  UPDATE ${flyway:defaultSchema}.routine SET run_id = uuidv7(), run_until = opened_at + interval '3 hours'
  WHERE routine.id = target_id AND routine.run_id IS NULL AND routine.created_by_id IS NOT NULL
  RETURNING routine.* INTO opened;
  IF opened.id IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
  VALUES (event_id, jsonb_build_object('id', event_id, 'event', 'routine.due',
    'externalTenantId', opened.tenant_id, 'sequence', NULL,
    'createdAt', to_char(opened_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', jsonb_build_object('routineId', opened.id, 'runId', opened.run_id, 'name', opened.name,
      'instructions', opened.instructions, 'createdById', opened.created_by_id,
      'recipientId', CASE WHEN opened.owner_kind = 'PERSON' OR opened.results_in_private THEN opened.created_by_id END,
      'groupId', CASE WHEN opened.owner_kind = 'GROUP' THEN opened.owner_id END,
      'dueAt', to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'deadline', to_char((opened_at + interval '2 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'lastResult', opened.last_result,
      'lastRunAt', to_char(opened.last_run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'idempotencyKey', 'routine-run:' || opened.run_id))::text, opened_at);
  RETURN opened.run_id;
END
$$;

-- What came of a run: whether the routine is paused now, or null when that run is not the one going on. The third failure
-- in a row pauses it. A run that kept nothing new for the next one leaves what was kept.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_end_run(target_id uuid, target_run_id uuid, outcome text, kept_result text,
  ended_at timestamp with time zone)
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ended ${flyway:defaultSchema}.routine%ROWTYPE;
BEGIN
  UPDATE ${flyway:defaultSchema}.routine SET run_id = NULL, run_until = NULL, last_run_at = ended_at, last_outcome = outcome,
    failures = CASE WHEN outcome = 'FAILED' THEN routine.failures + 1 ELSE 0 END,
    last_result = CASE WHEN outcome = 'FAILED' THEN routine.last_result ELSE COALESCE(left(kept_result, 4000), routine.last_result) END
  WHERE routine.id = target_id AND routine.run_id = target_run_id
  RETURNING routine.* INTO ended;
  IF ended.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF ended.failures >= 3 THEN
    PERFORM ${flyway:defaultSchema}.routine_pause(target_id, ended_at, 'FAILURES');
    RETURN true;
  END IF;
  RETURN ended.paused_at IS NOT NULL;
END
$$;

-- Give up the runs with no answer, as failures, and open those that are due. One due while another run is going on is
-- skipped, and several missed while nothing swept are one run. How many it opened.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_start_due_runs(sweep_at timestamp with time zone, max_runs integer)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target ${flyway:defaultSchema}.routine%ROWTYPE;
  opened integer := 0;
BEGIN
  FOR target IN SELECT * FROM ${flyway:defaultSchema}.routine WHERE routine.run_until <= sweep_at
    ORDER BY routine.run_until, routine.id LIMIT max_runs FOR UPDATE SKIP LOCKED
  LOOP
    -- Nobody answered for this run, so the service is the one to tell of it; the third in a row is told as the pause it causes.
    DELETE FROM ${flyway:defaultSchema}.reminder_notice
    WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'runId' = target.run_id::text;
    IF ${flyway:defaultSchema}.routine_end_run(target.id, target.run_id, 'FAILED', NULL, sweep_at) IS FALSE THEN
      PERFORM ${flyway:defaultSchema}.routine_tell(target.id, 'RUN_FAILED', NULL, sweep_at);
    END IF;
  END LOOP;
  FOR target IN SELECT * FROM ${flyway:defaultSchema}.routine WHERE routine.paused_at IS NULL AND routine.next_run_at <= sweep_at
    ORDER BY routine.next_run_at, routine.id LIMIT max_runs FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE ${flyway:defaultSchema}.routine SET next_run_at = ${flyway:defaultSchema}.routine_next_run(target.starts_on, target.run_time, target.recurrence,
      target.time_zone, sweep_at)
    WHERE routine.id = target.id;
    IF ${flyway:defaultSchema}.routine_open_run(target.id, target.next_run_at, sweep_at) IS NOT NULL THEN
      opened := opened + 1;
    END IF;
  END LOOP;
  RETURN opened;
END
$$;

-- The routines a person created follow their time zone, as their Reminders do.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_follow_zone(person_id text, zone text, changed_at timestamp with time zone)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  UPDATE ${flyway:defaultSchema}.routine SET time_zone = zone, next_run_at = CASE WHEN routine.next_run_at IS NOT NULL
    THEN ${flyway:defaultSchema}.routine_next_run(routine.starts_on, routine.run_time, routine.recurrence, zone, changed_at) END
  WHERE routine.created_by_id = person_id AND routine.time_zone <> zone
$$;

-- A Group's routine runs on behalf of who created it, so it is paused when they leave the Group.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_members_left(left_group_id text, person_ids text[], left_at timestamp with time zone)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT ${flyway:defaultSchema}.routine_pause(routine.id, left_at, 'CREATOR_LEFT') FROM ${flyway:defaultSchema}.routine
  WHERE routine.owner_kind = 'GROUP' AND routine.owner_id = left_group_id AND routine.created_by_id = ANY(person_ids)
$$;

-- V2's function, with the tenants that have a routine to run or a run to give up.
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
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_scopes_due(timestamp with time zone) FROM PUBLIC;

-- V3's function: a person's routines are erased with them, last results included.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_erase_person(erased_person_id text)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lists integer;
  target uuid;
BEGIN
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'routineId' IN (
    SELECT routine.id::text FROM ${flyway:defaultSchema}.routine
    WHERE routine.created_by_id = erased_person_id OR routine.owner_id = erased_person_id);
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'byId' = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.routine WHERE owner_kind = 'PERSON' AND owner_id = erased_person_id;
  -- A Group's routine runs on behalf of who created it, so it stops. What it kept for them in private goes with them.
  FOR target IN SELECT routine.id FROM ${flyway:defaultSchema}.routine WHERE routine.created_by_id = erased_person_id LOOP
    UPDATE ${flyway:defaultSchema}.routine SET created_by_id = NULL, run_id = NULL, run_until = NULL, results_in_private = NULL,
      last_result = CASE WHEN results_in_private THEN NULL ELSE last_result END
    WHERE routine.id = target;
    PERFORM ${flyway:defaultSchema}.routine_pause(target, pg_catalog.now(), 'CREATOR_LEFT');
  END LOOP;
  DELETE FROM ${flyway:defaultSchema}.reminder_talk_alert
  WHERE recipient_id = erased_person_id OR target_person_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_alert WHERE recipient_id = erased_person_id AND notified_at IS NULL;
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'recipientId' = erased_person_id;
  UPDATE ${flyway:defaultSchema}.reminder SET assignee_id = NULL WHERE assignee_id = erased_person_id;
  UPDATE ${flyway:defaultSchema}.reminder
  SET alerts = COALESCE((SELECT jsonb_agg(alert.value ORDER BY alert.ordinality)
      FROM jsonb_array_elements(reminder.alerts) WITH ORDINALITY AS alert(value, ordinality)
      WHERE NOT (alert.value ->> 'kind' = 'WHEN_TALKING'
        AND (reminder.created_by_id = erased_person_id OR alert.value ->> 'targetPersonId' = erased_person_id))),
    '[]'::jsonb)
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(reminder.alerts) AS alert(value)
    WHERE alert.value ->> 'kind' = 'WHEN_TALKING'
      AND (reminder.created_by_id = erased_person_id OR alert.value ->> 'targetPersonId' = erased_person_id));
  UPDATE ${flyway:defaultSchema}.reminder SET created_by_id = NULL WHERE created_by_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_person_zone WHERE person_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_group_member WHERE person_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_list WHERE owner_kind = 'PERSON' AND owner_id = erased_person_id;
  GET DIAGNOSTICS lists = ROW_COUNT;
  RETURN lists;
END
$$;

-- V8's function: a Group's routines are erased with it.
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
  DELETE FROM ${flyway:defaultSchema}.reminder_group_member WHERE group_id = erased_group_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_list WHERE owner_kind = 'GROUP' AND owner_id = erased_group_id;
  GET DIAGNOSTICS lists = ROW_COUNT;
  RETURN lists;
END
$$;

-- V13's function: a tenant's routines are erased with it.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_erase_tenant()
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  removed integer := 0;
  counted integer;
BEGIN
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_talk_alert
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_alert
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_list
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_person_zone
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.reminder_group_member
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  DELETE FROM ${flyway:defaultSchema}.routine
  WHERE application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  GET DIAGNOSTICS counted = ROW_COUNT;
  removed := removed + counted;
  RETURN removed;
END
$$;

GRANT EXECUTE ON FUNCTION
  ${flyway:defaultSchema}.routine_next_run(date, time without time zone, jsonb, text, timestamp with time zone),
  ${flyway:defaultSchema}.routine_tell(uuid, text, text, timestamp with time zone),
  ${flyway:defaultSchema}.routine_pause(uuid, timestamp with time zone, text),
  ${flyway:defaultSchema}.routine_open_run(uuid, timestamp with time zone, timestamp with time zone),
  ${flyway:defaultSchema}.routine_end_run(uuid, uuid, text, text, timestamp with time zone),
  ${flyway:defaultSchema}.routine_start_due_runs(timestamp with time zone, integer),
  ${flyway:defaultSchema}.routine_follow_zone(text, text, timestamp with time zone),
  ${flyway:defaultSchema}.routine_members_left(text, text[], timestamp with time zone),
  ${flyway:defaultSchema}.reminder_scopes_due(timestamp with time zone)
  TO reminders_runtime;
