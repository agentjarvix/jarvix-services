-- The tables of Mastra that the loads use, as @mastra/pg 1.41.1 creates them: the runs of a workflow, who executes
-- each, and the schedules. The service cannot create tables, so it starts Mastra with disableInit, and a test compares
-- this file with what the pinned Mastra creates.
CREATE SCHEMA IF NOT EXISTS mastra;

CREATE TABLE IF NOT EXISTS mastra.mastra_schedule_triggers (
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
CREATE TABLE IF NOT EXISTS mastra.mastra_schedules (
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
CREATE TABLE IF NOT EXISTS mastra.mastra_workflow_run_entries (
    workflow_name text NOT NULL,
    run_id text NOT NULL,
    seq integer NOT NULL,
    kind text NOT NULL,
    step_id text,
    payload jsonb,
    first_seq integer
);
CREATE TABLE IF NOT EXISTS mastra.mastra_workflow_run_owners (
    "runId" text NOT NULL,
    generation bigint NOT NULL,
    "ownerId" text NOT NULL,
    "leaseExpiresAt" bigint,
    "updatedAt" bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS mastra.mastra_workflow_runs (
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
CREATE TABLE IF NOT EXISTS mastra.mastra_workflow_snapshot (
    workflow_name text NOT NULL,
    run_id text NOT NULL,
    "resourceId" text,
    snapshot jsonb NOT NULL,
    "createdAt" timestamp without time zone NOT NULL,
    "updatedAt" timestamp without time zone NOT NULL,
    "createdAtZ" timestamp with time zone DEFAULT now(),
    "updatedAtZ" timestamp with time zone DEFAULT now()
);
ALTER TABLE ONLY mastra.mastra_workflow_snapshot ADD CONSTRAINT mastra_mastra_workflow_snapshot_workflow_name_run_id_key UNIQUE (workflow_name, run_id);
ALTER TABLE ONLY mastra.mastra_workflow_snapshot REPLICA IDENTITY USING INDEX mastra_mastra_workflow_snapshot_workflow_name_run_id_key;
ALTER TABLE ONLY mastra.mastra_schedule_triggers ADD CONSTRAINT mastra_schedule_triggers_pkey PRIMARY KEY (id);
ALTER TABLE ONLY mastra.mastra_schedules ADD CONSTRAINT mastra_schedules_pkey PRIMARY KEY (id);
ALTER TABLE ONLY mastra.mastra_workflow_run_entries ADD CONSTRAINT mastra_workflow_run_entries_pkey PRIMARY KEY (workflow_name, run_id, seq);
ALTER TABLE ONLY mastra.mastra_workflow_run_owners ADD CONSTRAINT mastra_workflow_run_owners_pkey PRIMARY KEY ("runId");
ALTER TABLE ONLY mastra.mastra_workflow_runs ADD CONSTRAINT mastra_workflow_runs_pkey PRIMARY KEY (workflow_name, run_id);
CREATE INDEX IF NOT EXISTS mastra_idx_mastra_schedule_triggers_schedule_fire ON mastra.mastra_schedule_triggers USING btree (schedule_id, actual_fire_at DESC);
CREATE INDEX IF NOT EXISTS mastra_idx_mastra_schedules_status_next_fire ON mastra.mastra_schedules USING btree (status, next_fire_at);
CREATE INDEX IF NOT EXISTS mastra_idx_mastra_schedules_tenant_created ON mastra.mastra_schedules USING btree (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_run_entries_state_base_idx ON mastra.mastra_workflow_run_entries USING btree (((payload ->> 'workflowName'::text)), ((payload ->> 'runId'::text))) WHERE (kind = 'state-base'::text);
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_run_entries_step_idx ON mastra.mastra_workflow_run_entries USING btree (workflow_name, run_id, kind, step_id, seq);
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_runs_name_createdat_idx ON mastra.mastra_workflow_runs USING btree (workflow_name, "createdAt" DESC);
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_runs_name_status_createdat_idx ON mastra.mastra_workflow_runs USING btree (workflow_name, status, "createdAt" DESC);
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_runs_threadid_idx ON mastra.mastra_workflow_runs USING btree ("threadId");
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_snapshot_name_createdat_idx ON mastra.mastra_workflow_snapshot USING btree (workflow_name, "createdAt" DESC);
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_snapshot_name_status_createdat_idx ON mastra.mastra_workflow_snapshot USING btree (workflow_name, ((snapshot ->> 'status'::text)), "createdAt" DESC);
CREATE INDEX IF NOT EXISTS mastra_mastra_workflow_snapshot_threadid_idx ON mastra.mastra_workflow_snapshot USING btree (COALESCE((jsonb_path_query_first(snapshot, '$."context".*?(@."status" == "suspended")."suspendPayload"."__streamState"."messageList"."memoryInfo"."threadId"'::jsonpath) #>> '{}'::text[]), (snapshot #>> '{context,input,messageListState,memoryInfo,threadId}'::text[])));
CREATE UNIQUE INDEX IF NOT EXISTS mastra_schedule_triggers_tenant_key ON mastra.mastra_schedule_triggers USING btree (tenant_id, tenant_key);
CREATE UNIQUE INDEX IF NOT EXISTS mastra_schedules_tenant_key ON mastra.mastra_schedules USING btree (tenant_id, tenant_key);

GRANT USAGE ON SCHEMA mastra TO providers_loader;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA mastra TO providers_loader;
