-- #162: the last agent of a customer was erased, and what the customer kept goes too, whichever agent kept it: its history
-- with the Providers, its Provider preferences and its neighbors offers. The Providers themselves are not the customer's.
-- This is what leaves nothing behind when an agent was erased before the service could be told, or when an erasure
-- stopped half-way.
--
-- A call is bound to one agent by row-level security, so the runtime role cannot see the other agents' rows. The function
-- runs with the rights of its owner instead, which row-level security does not bind on these tables. It takes no
-- argument: the platform and the customer come from the call's own settings, and either one missing matches nothing, so
-- the reach is the customer that the verified call names and no other.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.provider_erase_tenant()
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  DELETE FROM ${flyway:defaultSchema}.provider_history
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.provider_preference
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
  DELETE FROM ${flyway:defaultSchema}.neighbors_offer
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.provider_erase_tenant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.provider_erase_tenant() TO providers_runtime;
