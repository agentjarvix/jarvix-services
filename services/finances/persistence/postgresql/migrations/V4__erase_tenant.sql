-- #162: the last agent of a customer was erased, and the customer's own finances go with it: every cashbook of the
-- platform and customer, whichever agent kept it, with the accounts, transactions and receipts below. This is what
-- leaves nothing behind when an agent was erased before the service could be told, or when an erasure stopped half-way.
--
-- A call is bound to one agent by row-level security, so as the runtime role it cannot see the other agents' rows: both
-- functions run with the rights of their owner, which the owner's policy lets see every agent. They take no argument.
-- The platform and the customer come from the call's own settings, and either one missing matches nothing, so the
-- reach is the customer that the verified call names and no other. As for an agent, the service reads the storage keys
-- first, deletes the files, and erases the rows after, so a failure of the storage leaves the keys for a second try.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.finance_tenant_receipt_keys()
RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(array_agg(rc.storage_key), '{}')
  FROM ${flyway:defaultSchema}.finance_receipt AS rc
  WHERE rc.platform_id = nullif(current_setting('app.platform_id', true), '')
    AND rc.tenant_id = nullif(current_setting('app.tenant_id', true), '')
$$;

CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.finance_erase_tenant()
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  DELETE FROM ${flyway:defaultSchema}.cashbook
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '')
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.finance_tenant_receipt_keys(), ${flyway:defaultSchema}.finance_erase_tenant()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.finance_tenant_receipt_keys(), ${flyway:defaultSchema}.finance_erase_tenant()
  TO finances_runtime;
