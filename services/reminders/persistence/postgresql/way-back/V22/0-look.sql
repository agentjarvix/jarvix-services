-- Counts what going back from V22 would change. It only reads, and runs before and after 1-functions.sql: at the end all
-- are 0. Before V21, a function of the same name erased one agent; V22's is the one that runs with its owner's rights.
SELECT
  (SELECT count(*) FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'services_reminders' AND p.proname = 'reminder_erase_tenant' AND p.prosecdef) AS functions_to_drop,
  (SELECT count(*) FROM services_reminders.flyway_schema_history WHERE version = '22') AS migrations_to_forget;
