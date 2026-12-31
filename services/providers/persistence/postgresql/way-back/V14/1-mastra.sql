-- V14's way back: the seven tables of Mastra that it dropped, as V4 and V12 made them, for the version before, which starts
-- Mastra on them. They were empty where the service has run, and come back empty. It also removes V14 from Flyway's
-- history, so that Flyway makes it again when the newer version comes back.
-- IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. The service is stopped first, both
-- `serve` and the loaders. It runs as the owner of the tables, after the way back of V15.
BEGIN;
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND (pg_has_role(login.oid, 'providers_runtime', 'MEMBER') OR pg_has_role(login.oid, 'providers_loader', 'MEMBER'))) THEN
    RAISE EXCEPTION 'Providers is still connected: stop it first';
  END IF;
  -- Flyway does not run the version again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_providers.flyway_schema_history AS later
      JOIN services_providers.flyway_schema_history AS made
        ON made.version = '14' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V14: go back from that one first';
  END IF;
END
$check$;

-- V4:
-- The tables of Mastra that the loads use, as @mastra/pg 1.41.1 creates them: the runs of a workflow, who executes
-- each, and the schedules. The service cannot create tables, so it starts Mastra with disableInit, and a test compares
-- this file with what the pinned Mastra creates.
CREATE TABLE IF NOT EXISTS services_providers.mastra_schedule_triggers (
    id text NOT NULL,
    schedule_id text NOT NULL,
    run_id text,
    scheduled_fire_at bigint NOT NULL,
    actual_fire_at bigint NOT NULL,
    outcome text NOT NULL,
    error text,
    trigger_kind text NOT NULL,
    parent_trigger_id text,
    metadata jsonb,
    tenant_id text,
    tenant_key text
);
CREATE TABLE IF NOT EXISTS services_providers.mastra_schedules (
    id text NOT NULL,
    target jsonb NOT NULL,
    cron text NOT NULL,
    timezone text,
    status text NOT NULL,
    next_fire_at bigint NOT NULL,
    last_fire_at bigint,
    last_run_id text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    metadata jsonb,
    owner_type text,
    owner_id text,
    run_at bigint,
    end_at bigint,
    tenant_id text,
    tenant_key text
);
CREATE TABLE IF NOT EXISTS services_providers.mastra_workflow_run_entries (
    workflow_name text NOT NULL,
    run_id text NOT NULL,
    seq integer NOT NULL,
    kind text NOT NULL,
    step_id text,
    payload jsonb,
    first_seq integer
);
CREATE TABLE IF NOT EXISTS services_providers.mastra_workflow_run_owners (
    "runId" text NOT NULL,
    generation bigint NOT NULL,
    "ownerId" text NOT NULL,
    "leaseExpiresAt" bigint,
    "updatedAt" bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS services_providers.mastra_workflow_runs (
    workflow_name text NOT NULL,
    run_id text NOT NULL,
    "resourceId" text,
    "threadId" text,
    status text NOT NULL,
    header jsonb NOT NULL,
    "lastSeq" integer NOT NULL,
    "startStateSeq" integer NOT NULL,
    "stateShared" boolean NOT NULL,
    "stateSeq" integer NOT NULL,
    "statePatchCount" integer NOT NULL,
    "statePatchBytes" integer NOT NULL,
    "stateBytes" integer,
    "runToken" text NOT NULL,
    "createdAt" timestamp without time zone NOT NULL,
    "updatedAt" timestamp without time zone NOT NULL,
    step_graph jsonb,
    "createdAtZ" timestamp with time zone DEFAULT now(),
    "updatedAtZ" timestamp with time zone DEFAULT now()
);
CREATE TABLE IF NOT EXISTS services_providers.mastra_workflow_snapshot (
    workflow_name text NOT NULL,
    run_id text NOT NULL,
    "resourceId" text,
    snapshot jsonb NOT NULL,
    "createdAt" timestamp without time zone NOT NULL,
    "updatedAt" timestamp without time zone NOT NULL,
    "createdAtZ" timestamp with time zone DEFAULT now(),
    "updatedAtZ" timestamp with time zone DEFAULT now()
);
ALTER TABLE ONLY services_providers.mastra_workflow_snapshot ADD CONSTRAINT services_providers_mastra_workflow_snapshot_workflow_name_run_id_key UNIQUE (workflow_name, run_id);
ALTER TABLE ONLY services_providers.mastra_workflow_snapshot REPLICA IDENTITY USING INDEX services_providers_mastra_workflow_snapshot_workflow_name_run_id_key;
ALTER TABLE ONLY services_providers.mastra_schedule_triggers ADD CONSTRAINT mastra_schedule_triggers_pkey PRIMARY KEY (id);
ALTER TABLE ONLY services_providers.mastra_schedules ADD CONSTRAINT mastra_schedules_pkey PRIMARY KEY (id);
ALTER TABLE ONLY services_providers.mastra_workflow_run_entries ADD CONSTRAINT mastra_workflow_run_entries_pkey PRIMARY KEY (workflow_name, run_id, seq);
ALTER TABLE ONLY services_providers.mastra_workflow_run_owners ADD CONSTRAINT mastra_workflow_run_owners_pkey PRIMARY KEY ("runId");
ALTER TABLE ONLY services_providers.mastra_workflow_runs ADD CONSTRAINT mastra_workflow_runs_pkey PRIMARY KEY (workflow_name, run_id);
CREATE INDEX IF NOT EXISTS services_providers_idx_mastra_schedule_triggers_schedule_fire ON services_providers.mastra_schedule_triggers USING btree (schedule_id, actual_fire_at DESC);
CREATE INDEX IF NOT EXISTS services_providers_idx_mastra_schedules_status_next_fire ON services_providers.mastra_schedules USING btree (status, next_fire_at);
CREATE INDEX IF NOT EXISTS services_providers_idx_mastra_schedules_tenant_created ON services_providers.mastra_schedules USING btree (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS services_providers_mastra_workflow_run_entries_state_base_idx ON services_providers.mastra_workflow_run_entries USING btree (((payload ->> 'workflowName'::text)), ((payload ->> 'runId'::text))) WHERE (kind = 'state-base'::text);
CREATE INDEX IF NOT EXISTS services_providers_mastra_workflow_run_entries_step_idx ON services_providers.mastra_workflow_run_entries USING btree (workflow_name, run_id, kind, step_id, seq);
CREATE INDEX IF NOT EXISTS services_providers_mastra_workflow_runs_name_createdat_idx ON services_providers.mastra_workflow_runs USING btree (workflow_name, "createdAt" DESC);
-- Mastra names an index after the schema and, when that is over 63 bytes, cuts it to 54 and adds the first 8 hex
-- digits of the full name's sha256. Flyway cannot compute that, so this one is built here.
DO $mastra$
DECLARE
  index_name text := 'services_providers_mastra_workflow_runs_name_status_createdat_idx';
BEGIN
  IF octet_length(index_name) > 63 THEN
    index_name := left(index_name, 54) || '_' || left(encode(sha256(convert_to(index_name, 'UTF8')), 'hex'), 8);
  END IF;
  EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON services_providers.mastra_workflow_runs USING btree (workflow_name, status, "createdAt" DESC)', index_name);
END;
$mastra$;
CREATE INDEX IF NOT EXISTS services_providers_mastra_workflow_runs_threadid_idx ON services_providers.mastra_workflow_runs USING btree ("threadId");
CREATE INDEX IF NOT EXISTS services_providers_mastra_workflow_snapshot_name_createdat_idx ON services_providers.mastra_workflow_snapshot USING btree (workflow_name, "createdAt" DESC);
CREATE INDEX IF NOT EXISTS services_providers_mastra_workflow_snapshot_name_status_createdat_idx ON services_providers.mastra_workflow_snapshot USING btree (workflow_name, ((snapshot ->> 'status'::text)), "createdAt" DESC);
CREATE INDEX IF NOT EXISTS services_providers_mastra_workflow_snapshot_threadid_idx ON services_providers.mastra_workflow_snapshot USING btree (COALESCE((jsonb_path_query_first(snapshot, '$."context".*?(@."status" == "suspended")."suspendPayload"."__streamState"."messageList"."memoryInfo"."threadId"'::jsonpath) #>> '{}'::text[]), (snapshot #>> '{context,input,messageListState,memoryInfo,threadId}'::text[])));
CREATE UNIQUE INDEX IF NOT EXISTS mastra_schedule_triggers_tenant_key ON services_providers.mastra_schedule_triggers USING btree (tenant_id, tenant_key);
CREATE UNIQUE INDEX IF NOT EXISTS mastra_schedules_tenant_key ON services_providers.mastra_schedules USING btree (tenant_id, tenant_key);

GRANT SELECT, INSERT, UPDATE, DELETE ON services_providers.mastra_schedule_triggers, services_providers.mastra_schedules, services_providers.mastra_workflow_run_entries, services_providers.mastra_workflow_run_owners, services_providers.mastra_workflow_runs, services_providers.mastra_workflow_snapshot TO providers_loader;

-- V12:
-- The table of workflow definitions that @mastra/pg 1.41.1 creates and that Mastra reads when its workers start
-- (`startWorkers` lists the stored definitions). V4 did not have it; the service cannot create tables, so it is here as
-- the pinned Mastra creates it, and the test of Mastra's tables compares it.
CREATE TABLE IF NOT EXISTS services_providers.mastra_workflow_definitions (
    id text NOT NULL,
    description text,
    metadata jsonb,
    "inputSchema" jsonb NOT NULL,
    "outputSchema" jsonb NOT NULL,
    "stateSchema" jsonb,
    "requestContextSchema" jsonb,
    graph jsonb NOT NULL,
    schedule jsonb,
    status text NOT NULL,
    source text NOT NULL,
    "authorId" text,
    "createdAt" timestamp without time zone NOT NULL,
    "updatedAt" timestamp without time zone NOT NULL,
    "createdAtZ" timestamp with time zone DEFAULT now(),
    "updatedAtZ" timestamp with time zone DEFAULT now(),
    CONSTRAINT mastra_workflow_definitions_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS services_providers_idx_workflow_definitions_status ON services_providers.mastra_workflow_definitions USING btree (status);

GRANT SELECT, INSERT, UPDATE, DELETE ON services_providers.mastra_workflow_definitions TO providers_loader;

DELETE FROM services_providers.flyway_schema_history WHERE version = '14';
COMMIT;
