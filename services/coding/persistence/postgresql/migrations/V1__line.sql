-- The line of the pieces of work that wait for a computer. It holds only ids, times, limits and states: never what was
-- asked, a file or a name. A transaction names whom it acts for in app.platform_id, app.tenant_id
-- and app.agent_id, and without them no row is visible: an agent's id is its own only within its tenant. Only the functions below look at every tenant, to share the computers between them.

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.coding_request (
  platform_id text NOT NULL DEFAULT nullif(current_setting('app.platform_id', true), '')
    CONSTRAINT coding_request_platform_id_check CHECK (length(platform_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT coding_request_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  agent_id text NOT NULL DEFAULT nullif(current_setting('app.agent_id', true), '')
    CONSTRAINT coding_request_agent_id_check CHECK (length(agent_id) BETWEEN 1 AND 200),
  id uuid NOT NULL,
  person_id text NOT NULL CONSTRAINT coding_request_person_id_check CHECK (length(person_id) BETWEEN 1 AND 200),
  state text NOT NULL DEFAULT 'WAITING'
    CONSTRAINT coding_request_state_check CHECK (state IN ('WAITING', 'RUNNING', 'DONE')),
  end_reason text CONSTRAINT coding_request_end_reason_check CHECK (end_reason IN ('ENDED', 'LOST', 'WAITED_TOO_LONG')),
  tenant_most integer NOT NULL CONSTRAINT coding_request_tenant_most_check CHECK (tenant_most > 0),
  time_limit_seconds integer NOT NULL
    CONSTRAINT coding_request_time_limit_check CHECK (time_limit_seconds > 0),
  requested_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
  waits_until timestamp with time zone NOT NULL,
  started_at timestamp with time zone,
  seen_at timestamp with time zone,
  ended_at timestamp with time zone,
  machine_seconds integer GENERATED ALWAYS AS (CASE
      WHEN ended_at IS NULL THEN NULL
      WHEN started_at IS NULL THEN 0
      ELSE ceil(extract(epoch FROM ended_at - started_at))::integer END) STORED,
  CONSTRAINT coding_request_pkey PRIMARY KEY (platform_id, tenant_id, agent_id, id),
  CONSTRAINT coding_request_done_check
    CHECK ((state = 'DONE') = (ended_at IS NOT NULL) AND (state = 'DONE') = (end_reason IS NOT NULL)),
  CONSTRAINT coding_request_running_check CHECK (state <> 'RUNNING' OR seen_at IS NOT NULL)
);
COMMENT ON TABLE ${flyway:defaultSchema}.coding_request IS
  'One piece of work, from entering the line until its computer ends. The id is chosen by whoever asks, so asking again counts once.';
COMMENT ON COLUMN ${flyway:defaultSchema}.coding_request.seen_at IS
  'The last sign of life since it took a place. A computer that dies is counted only until here.';
COMMENT ON COLUMN ${flyway:defaultSchema}.coding_request.machine_seconds IS
  'From when the computer started until it ended, rounded up. The time in the line does not count.';
-- A person has one piece of work at a time, whatever takes the places. The same id with another agent is another person.
CREATE UNIQUE INDEX IF NOT EXISTS coding_request_person_running_idx
  ON ${flyway:defaultSchema}.coding_request (platform_id, tenant_id, agent_id, person_id) WHERE state = 'RUNNING';
CREATE INDEX IF NOT EXISTS coding_request_open_idx
  ON ${flyway:defaultSchema}.coding_request (state, requested_at) WHERE state <> 'DONE';

-- When each tenant was last given a place, whichever of its agents asked: the one that was served longest ago goes next.
CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.coding_tenant_turn (
  platform_id text NOT NULL,
  tenant_id text NOT NULL,
  last_served_at timestamp with time zone NOT NULL,
  CONSTRAINT coding_tenant_turn_pkey PRIMARY KEY (platform_id, tenant_id)
);

-- One row, held by whoever is giving a place, so that two pods never count the places at the same time.
CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.coding_capacity (
  id boolean DEFAULT true CONSTRAINT coding_capacity_pkey PRIMARY KEY CONSTRAINT coding_capacity_one_check CHECK (id)
);
INSERT INTO ${flyway:defaultSchema}.coding_capacity (id) VALUES (true) ON CONFLICT DO NOTHING;

ALTER TABLE ${flyway:defaultSchema}.coding_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.coding_request FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_isolation ON ${flyway:defaultSchema}.coding_request;
CREATE POLICY agent_isolation ON ${flyway:defaultSchema}.coding_request
  USING (platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '')
    AND agent_id = nullif(current_setting('app.agent_id', true), ''));
DROP POLICY IF EXISTS owner_access ON ${flyway:defaultSchema}.coding_request;
CREATE POLICY owner_access ON ${flyway:defaultSchema}.coding_request TO coding_owner USING (true);
GRANT SELECT, INSERT ON ${flyway:defaultSchema}.coding_request TO coding_runtime;
GRANT UPDATE (state, end_reason, started_at, seen_at, ended_at) ON ${flyway:defaultSchema}.coding_request
  TO coding_runtime;

-- Gives the next place, or no row when every place is taken or nobody may go in. The next is the oldest request of the
-- tenant that was served longest ago, among those below their most and whose person has nothing running.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.coding_take_place(places integer)
RETURNS SETOF ${flyway:defaultSchema}.coding_request
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  chosen ${flyway:defaultSchema}.coding_request;
BEGIN
  -- Each statement after this one sees what the previous holder of the row committed.
  PERFORM 1 FROM ${flyway:defaultSchema}.coding_capacity FOR UPDATE;
  IF (SELECT count(*) FROM ${flyway:defaultSchema}.coding_request WHERE state = 'RUNNING') >= places THEN
    RETURN;
  END IF;
  SELECT request.* INTO chosen
    FROM ${flyway:defaultSchema}.coding_request AS request
    LEFT JOIN ${flyway:defaultSchema}.coding_tenant_turn AS turn USING (platform_id, tenant_id)
    WHERE request.state = 'WAITING' AND request.waits_until > clock_timestamp()
      AND (SELECT count(*) FROM ${flyway:defaultSchema}.coding_request AS running
        WHERE running.state = 'RUNNING' AND running.platform_id = request.platform_id
          AND running.tenant_id = request.tenant_id) < request.tenant_most
      AND NOT EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.coding_request AS running
        WHERE running.state = 'RUNNING' AND running.platform_id = request.platform_id
          AND running.tenant_id = request.tenant_id AND running.agent_id = request.agent_id
          AND running.person_id = request.person_id)
    ORDER BY turn.last_served_at NULLS FIRST, request.requested_at, request.id
    LIMIT 1
    FOR UPDATE OF request SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  INSERT INTO ${flyway:defaultSchema}.coding_tenant_turn AS turn (platform_id, tenant_id, last_served_at)
    VALUES (chosen.platform_id, chosen.tenant_id, clock_timestamp())
    ON CONFLICT (platform_id, tenant_id) DO UPDATE SET last_served_at = excluded.last_served_at;
  RETURN QUERY UPDATE ${flyway:defaultSchema}.coding_request AS request
    SET state = 'RUNNING', seen_at = clock_timestamp()
    WHERE request.platform_id = chosen.platform_id AND request.tenant_id = chosen.tenant_id
      AND request.agent_id = chosen.agent_id AND request.id = chosen.id
    RETURNING request.*;
END
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.coding_take_place(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.coding_take_place(integer) TO coding_runtime;

-- Ends what nobody else will: a request that waited too long, and a computer that stopped giving signs of life, which is
-- counted only until the last one. One that has not started yet has `start_seconds` to do so. Several pods may ask at once, and each request is ended by one of them.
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
      ended_at = CASE request.state WHEN 'WAITING' THEN clock_timestamp() ELSE request.seen_at END
    FROM overdue
    WHERE request.platform_id = overdue.platform_id AND request.tenant_id = overdue.tenant_id
      AND request.agent_id = overdue.agent_id AND request.id = overdue.id
    RETURNING request.*
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.coding_end_overdue(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.coding_end_overdue(integer, integer) TO coding_runtime;
