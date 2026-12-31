-- #162: an agent was erased. Everything the agent kept goes: its cashbooks, with the accounts, transactions and receipts
-- below them (the keys of the tables remove them with the cashbook). As for a person or a group, the service reads the
-- storage keys first, deletes the files, and erases the rows after, so a failure of the storage leaves the rows, and with
-- them the keys, for a second try.
--
-- Both functions name the platform, the customer and the agent of the call themselves, so a connection that row-level
-- security does not bind, as the owner's, still reaches this agent only. With no call settings they match nothing.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.finance_agent_receipt_keys()
RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(array_agg(rc.storage_key), '{}')
  FROM ${flyway:defaultSchema}.finance_receipt AS rc
  WHERE rc.platform_id = nullif(current_setting('app.platform_id', true), '')
    AND rc.tenant_id = nullif(current_setting('app.tenant_id', true), '')
    AND rc.agent_id = nullif(current_setting('app.agent_id', true), '')
$$;

CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.finance_erase_agent()
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  DELETE FROM ${flyway:defaultSchema}.cashbook
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '')
    AND agent_id = nullif(current_setting('app.agent_id', true), '')
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.finance_agent_receipt_keys(), ${flyway:defaultSchema}.finance_erase_agent()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.finance_agent_receipt_keys(), ${flyway:defaultSchema}.finance_erase_agent()
  TO finances_runtime;
