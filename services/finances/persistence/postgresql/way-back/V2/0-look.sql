-- Counts what going back from V2 would change. It only reads, and runs before and after 1-names.sql: at the end all are
-- 0. The rows are read as JSON, so that it also works once the columns have their earlier names.
WITH kept AS (
  SELECT to_jsonb(t0) AS item FROM services_finances.cashbook AS t0
  UNION ALL SELECT to_jsonb(t1) FROM services_finances.finance_account AS t1
  UNION ALL SELECT to_jsonb(t2) FROM services_finances.finance_transaction AS t2
  UNION ALL SELECT to_jsonb(t3) FROM services_finances.finance_receipt AS t3
)
SELECT
  (SELECT count(*) FROM (
    SELECT 1 FROM kept WHERE item ? 'agent_id' GROUP BY item ->> 'platform_id', item ->> 'agent_id'
    HAVING count(DISTINCT item ->> 'tenant_id') > 1) AS shared) AS agent_ids_of_two_customers,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'services_finances'
    AND column_name = 'agent_id') AS tables_to_rename,
  (SELECT count(*) FROM services_finances.flyway_schema_history WHERE version = '2') AS migrations_to_forget;
