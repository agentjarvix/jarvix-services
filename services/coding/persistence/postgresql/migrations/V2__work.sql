-- What the service needs to run a piece of work and to give its result back: who its computer is, how it ended, and
-- when to tell the platform again. What was asked and what came out stay in the object storage, never here.
ALTER TABLE ${flyway:defaultSchema}.coding_request
  ADD COLUMN IF NOT EXISTS outcome text CONSTRAINT coding_request_outcome_check CHECK (outcome IN
    ('DONE', 'TIME_LIMIT', 'MONEY_LIMIT', 'ACCOUNT_USED_UP', 'ACCOUNT_BUSY', 'WAITED_TOO_LONG', 'COULD_NOT_START',
      'FAILED')),
  ADD COLUMN IF NOT EXISTS computer_token_hash text,
  ADD COLUMN IF NOT EXISTS settle_after timestamp with time zone,
  ADD COLUMN IF NOT EXISTS settle_attempts integer NOT NULL DEFAULT 0;
COMMENT ON COLUMN ${flyway:defaultSchema}.coding_request.computer_token_hash IS
  'SHA-256 of the token its computer calls with. The token itself is never kept, and this goes away when the work ends.';
COMMENT ON COLUMN ${flyway:defaultSchema}.coding_request.settle_after IS
  'When to take the computer away and to give the result again. Null before the end, and once both are done.';

-- A person who was erased leaves the request with its times, for the machine time, and with nobody in it.
ALTER TABLE ${flyway:defaultSchema}.coding_request ALTER COLUMN person_id DROP NOT NULL;
ALTER TABLE ${flyway:defaultSchema}.coding_request DROP CONSTRAINT IF EXISTS coding_request_erased_check;
ALTER TABLE ${flyway:defaultSchema}.coding_request ADD CONSTRAINT coding_request_erased_check
  CHECK (person_id IS NOT NULL OR (state = 'DONE' AND settle_after IS NULL));

CREATE UNIQUE INDEX IF NOT EXISTS coding_request_token_idx
  ON ${flyway:defaultSchema}.coding_request (computer_token_hash) WHERE computer_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS coding_request_settle_idx
  ON ${flyway:defaultSchema}.coding_request (settle_after) WHERE settle_after IS NOT NULL;
CREATE INDEX IF NOT EXISTS coding_request_usage_idx
  ON ${flyway:defaultSchema}.coding_request (platform_id, ended_at, id) WHERE started_at IS NOT NULL;

GRANT UPDATE (person_id, outcome, computer_token_hash, settle_after, settle_attempts)
  ON ${flyway:defaultSchema}.coding_request TO coding_runtime;

-- As in V1, and it now says how each one ended and leaves it to be settled.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.coding_end_overdue(silent_seconds integer, start_seconds integer)
RETURNS SETOF ${flyway:defaultSchema}.coding_request
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH overdue AS (
    SELECT request.platform_id, request.tenant_id, request.agent_id, request.id
    FROM ${flyway:defaultSchema}.coding_request AS request
    WHERE (request.state = 'WAITING' AND request.waits_until <= clock_timestamp())
      OR (request.state = 'RUNNING' AND request.seen_at <= clock_timestamp()
        - make_interval(secs => CASE WHEN request.started_at IS NULL THEN start_seconds ELSE silent_seconds END))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE ${flyway:defaultSchema}.coding_request AS request
    SET state = 'DONE',
      end_reason = CASE request.state WHEN 'WAITING' THEN 'WAITED_TOO_LONG' ELSE 'LOST' END,
      ended_at = CASE request.state WHEN 'WAITING' THEN clock_timestamp() ELSE request.seen_at END,
      outcome = CASE WHEN request.state = 'WAITING' THEN 'WAITED_TOO_LONG'
        WHEN request.started_at IS NULL THEN 'COULD_NOT_START' ELSE 'FAILED' END,
      computer_token_hash = NULL,
      settle_after = clock_timestamp()
    FROM overdue
    WHERE request.platform_id = overdue.platform_id AND request.tenant_id = overdue.tenant_id
      AND request.agent_id = overdue.agent_id AND request.id = overdue.id
    RETURNING request.*
$$;

-- Whose computer calls with this token, while its work runs. The token is what says the tenant and the agent.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.coding_by_token(token_hash text)
RETURNS SETOF ${flyway:defaultSchema}.coding_request
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT request.* FROM ${flyway:defaultSchema}.coding_request AS request
    WHERE request.computer_token_hash = token_hash AND request.state = 'RUNNING'
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.coding_by_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.coding_by_token(text) TO coding_runtime;

-- Takes the ended ones that are due to be settled, each by one pod. One that is not settled comes back later, after
-- twice as long each time, up to 15 minutes.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.coding_take_unsettled(most integer)
RETURNS SETOF ${flyway:defaultSchema}.coding_request
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH due AS (
    SELECT request.platform_id, request.tenant_id, request.agent_id, request.id
    FROM ${flyway:defaultSchema}.coding_request AS request
    WHERE request.settle_after <= clock_timestamp()
    ORDER BY request.settle_after LIMIT most
    FOR UPDATE SKIP LOCKED
  )
  UPDATE ${flyway:defaultSchema}.coding_request AS request
    SET settle_attempts = request.settle_attempts + 1,
      settle_after = clock_timestamp()
        + make_interval(secs => least(900, 60 * power(2, least(request.settle_attempts, 10))))
    FROM due
    WHERE request.platform_id = due.platform_id AND request.tenant_id = due.tenant_id
      AND request.agent_id = due.agent_id AND request.id = due.id
    RETURNING request.*
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.coding_take_unsettled(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.coding_take_unsettled(integer) TO coding_runtime;

-- The machine time of one platform, over all of its tenants and agents, by when each computer ended. The time is given as text,
-- with all of its digits, so that the next page begins exactly where this one ended.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.coding_usage(
  platform text, ended_from timestamp with time zone, ended_before timestamp with time zone,
  after_time timestamp with time zone, after_id uuid, most integer)
RETURNS TABLE (id uuid, tenant_id text, agent_id text, machine_seconds integer, finished_at text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT request.id, request.tenant_id, request.agent_id, request.machine_seconds,
      to_char(request.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    FROM ${flyway:defaultSchema}.coding_request AS request
    WHERE request.platform_id = platform AND request.started_at IS NOT NULL
      AND request.ended_at >= ended_from AND request.ended_at < ended_before
      AND (after_time IS NULL OR (request.ended_at, request.id) > (after_time, after_id))
    ORDER BY request.ended_at, request.id
    LIMIT most
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.coding_usage(
  text, timestamp with time zone, timestamp with time zone, timestamp with time zone, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.coding_usage(
  text, timestamp with time zone, timestamp with time zone, timestamp with time zone, uuid, integer) TO coding_runtime;

-- Deletes what is kept of the agent that the transaction acts for, and the turn of its tenant when nothing of the tenant
-- is left. What has not ended stays, because a computer may be running for it, and the answer is then false.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.coding_erase_agent()
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  platform text := nullif(current_setting('app.platform_id', true), '');
  tenant text := nullif(current_setting('app.tenant_id', true), '');
  agent text := nullif(current_setting('app.agent_id', true), '');
BEGIN
  IF platform IS NULL OR tenant IS NULL OR agent IS NULL THEN
    RAISE EXCEPTION 'The transaction acts for no agent';
  END IF;
  DELETE FROM ${flyway:defaultSchema}.coding_request AS request
    WHERE request.platform_id = platform AND request.tenant_id = tenant AND request.agent_id = agent
      AND request.state = 'DONE';
  DELETE FROM ${flyway:defaultSchema}.coding_tenant_turn AS turn
    WHERE turn.platform_id = platform AND turn.tenant_id = tenant
      AND NOT EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.coding_request AS request
        WHERE request.platform_id = platform AND request.tenant_id = tenant);
  RETURN NOT EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.coding_request AS request
    WHERE request.platform_id = platform AND request.tenant_id = tenant AND request.agent_id = agent);
END
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.coding_erase_agent() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.coding_erase_agent() TO coding_runtime;
