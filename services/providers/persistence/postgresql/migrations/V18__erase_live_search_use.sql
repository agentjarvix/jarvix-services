-- #290: erasing a customer also removes its counts of the live search. V17 left them, since they name no person, but they
-- name the customer, and nothing of a customer stays after it is erased. What all customers used together stays on the
-- month's row (tavily_quota), so the month's total is not given back.
--
-- V17 forces row-level security on this table, which so binds its owner too: without a policy of its own, the function
-- below, which runs with the owner's rights, would find no row and delete nothing, with no error.
CREATE POLICY owner_access ON ${flyway:defaultSchema}.live_search_use TO providers_owner USING (true);

-- V16's function with the last DELETE added. Its grants stay as they are.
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
  DELETE FROM ${flyway:defaultSchema}.live_search_use
  WHERE platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '');
$$;
