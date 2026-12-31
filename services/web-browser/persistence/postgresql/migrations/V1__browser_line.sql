-- Web Browser: the line of who waits for a place in a browser, shared by every pod. It holds only ids, times and what
-- kind of work it is: never an address, a password or anything of a page. The service has no other data.

-- One request for a place, from the moment it is made until its place is free again.
CREATE TABLE ${flyway:defaultSchema}.browser_request (
  id uuid PRIMARY KEY,
  -- The client that asked: only it may ask about the request.
  client_id text NOT NULL CONSTRAINT browser_request_client_id_check CHECK (length(client_id) BETWEEN 1 AND 200),
  platform_id text NOT NULL
    CONSTRAINT browser_request_platform_id_check CHECK (length(platform_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL CONSTRAINT browser_request_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  -- The agent of the tenant that it is for, which is also the one its person is of; null when it is for the whole tenant.
  agent_id text CONSTRAINT browser_request_agent_id_check CHECK (length(agent_id) BETWEEN 1 AND 200),
  kind text NOT NULL CONSTRAINT browser_request_kind_check CHECK (kind IN ('CONVERSATION', 'SITE', 'SESSION')),
  -- The person it is for, by the opaque id of whoever asked, only while the request is open: it goes away at the end.
  person_id text CONSTRAINT browser_request_person_id_check CHECK (length(person_id) BETWEEN 1 AND 200),
  -- The most places of this kind that the tenant may have at once, as it was when the request was made.
  tenant_most integer NOT NULL CONSTRAINT browser_request_tenant_most_check CHECK (tenant_most >= 1),
  person_most integer NOT NULL CONSTRAINT browser_request_person_most_check CHECK (person_most >= 1),
  state text NOT NULL DEFAULT 'WAITING'
    CONSTRAINT browser_request_state_check CHECK (state IN ('WAITING', 'RUNNING', 'DONE')),
  -- The pod that holds the call of whoever asked, and the pod whose place was given: our own addresses, never a site's.
  asked_pod text NOT NULL,
  pod text,
  requested_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
  -- After this the request gets no place any more.
  deadline_at timestamp with time zone NOT NULL,
  started_at timestamp with time zone,
  ended_at timestamp with time zone,
  -- The last sign of life of the pod that has the request: a pod that died is noticed by it.
  seen_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT browser_request_running_check
    CHECK (state <> 'RUNNING' OR (pod IS NOT NULL AND started_at IS NOT NULL)),
  CONSTRAINT browser_request_ended_check CHECK ((state = 'DONE') = (ended_at IS NOT NULL)),
  CONSTRAINT browser_request_forgets_person_check CHECK (state <> 'DONE' OR person_id IS NULL)
);
CREATE INDEX browser_request_open_idx
  ON ${flyway:defaultSchema}.browser_request (kind, platform_id, tenant_id, state, requested_at)
  WHERE state <> 'DONE';
CREATE INDEX browser_request_ended_idx ON ${flyway:defaultSchema}.browser_request (ended_at, id) WHERE state = 'DONE';

-- When each tenant was last given a place of a kind: the one served longest ago goes first. Whoever gives a place holds
-- this row, so two pods never count the places of one tenant at the same time.
CREATE TABLE ${flyway:defaultSchema}.browser_tenant_turn (
  platform_id text NOT NULL,
  tenant_id text NOT NULL,
  kind text NOT NULL CONSTRAINT browser_tenant_turn_kind_check CHECK (kind IN ('CONVERSATION', 'SITE', 'SESSION')),
  last_served_at timestamp with time zone NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (platform_id, tenant_id, kind)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.browser_request TO web_browser_runtime;
GRANT SELECT, INSERT, UPDATE ON ${flyway:defaultSchema}.browser_tenant_turn TO web_browser_runtime;
