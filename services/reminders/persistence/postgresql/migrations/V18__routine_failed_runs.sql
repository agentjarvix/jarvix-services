-- A run that failed says whether a next one is coming: none is when the routine is paused, as when someone runs a paused one
-- by hand, or when its recurrence has ended.

-- V16's function, with whether a routine whose run failed runs again.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.routine_tell(target_id uuid, action text, by_id text, told_at timestamp with time zone)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
  SELECT event.id, jsonb_build_object('id', event.id, 'event', 'routine.changed',
    'externalTenantId', routine.tenant_id, 'sequence', NULL,
    'createdAt', to_char(told_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', jsonb_build_object('routineId', routine.id, 'name', routine.name, 'action', action, 'byId', by_id,
      'pauseReason', CASE WHEN action = 'PAUSED' THEN routine.pause_reason END,
      'runsAgain', CASE WHEN action = 'RUN_FAILED' THEN routine.paused_at IS NULL AND routine.next_run_at IS NOT NULL END,
      'recipientId', CASE WHEN routine.owner_kind = 'PERSON' THEN routine.owner_id
        WHEN by_id IS NULL AND routine.results_in_private THEN routine.created_by_id END,
      'groupId', CASE WHEN routine.owner_kind = 'GROUP' THEN routine.owner_id END,
      'idempotencyKey', 'routine-changed:' || event.id))::text, told_at
  FROM ${flyway:defaultSchema}.routine CROSS JOIN (SELECT uuidv7() AS id) event
  WHERE routine.id = target_id
$$;

-- V16's function, except for what it returns: whether this run paused the routine, or null when that run is not the one
-- going on. One already paused is not paused again, so its failure is told as any other.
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
  IF ended.failures >= 3 AND ended.paused_at IS NULL THEN
    PERFORM ${flyway:defaultSchema}.routine_pause(target_id, ended_at, 'FAILURES');
    RETURN true;
  END IF;
  RETURN false;
END
$$;
