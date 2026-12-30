-- The loads no longer use Mastra: the daily load runs once and ends, and keeps nothing between runs. These are the six
-- tables V2 created for it, in this service's own schema and by name, and nothing else. Their indexes and constraints go
-- with them. The tables were empty where the service has run.
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_schedule_triggers;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_schedules;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_run_entries;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_run_owners;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_runs;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_snapshot;
