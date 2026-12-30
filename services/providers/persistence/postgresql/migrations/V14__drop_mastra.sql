-- The loads no longer use Mastra: the load process polls the cities itself and keeps where each stopped in
-- overture_scan_progress. These are the seven tables V4 and V12 created for Mastra, in this service's own schema and by
-- name, and nothing else. Their indexes and constraints go with them. The tables were empty where the service has run.
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_schedule_triggers;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_schedules;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_definitions;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_run_entries;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_run_owners;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_runs;
DROP TABLE IF EXISTS ${flyway:defaultSchema}.mastra_workflow_snapshot;
