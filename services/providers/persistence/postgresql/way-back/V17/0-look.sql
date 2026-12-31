-- Counts what going back from V17 would change. It only reads, and runs before and after 1-share.sql: at the end all
-- are 0. The customers' counts of the live search are the one thing that is lost.
SELECT
  (SELECT count(*) FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'services_providers' AND c.relname = 'live_search_use') AS tables_to_drop,
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'services_providers' AND table_name = 'tavily_quota'
      AND column_name IN ('shared_reservations', 'reserved_reservations')) AS columns_to_drop,
  (SELECT count(*) FROM services_providers.flyway_schema_history WHERE version = '17') AS migrations_to_forget;
