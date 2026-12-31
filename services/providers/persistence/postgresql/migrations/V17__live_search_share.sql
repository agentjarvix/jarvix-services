-- #240: the live search, which is paid by the search, is shared among the customers of a platform, so one customer cannot
-- spend what the others and the platform that opened the service need. The month's total, the part kept for the
-- platforms the operator names and the most one customer may use are settings; this is where each is counted.
--
-- Each customer's own count is one row a month, kept by platform and customer like every other table of the customer.
-- What all customers used together is two numbers on the month's row of the web source's count (tavily_quota), which is
-- the service's and holds no customer: the part the customers share, and the part kept for the named platforms. That row is also what the
-- admission locks, so two searches at once for the last place cannot both take it.
CREATE TABLE ${flyway:defaultSchema}.live_search_use (
  month_start date NOT NULL,
  platform_id text NOT NULL,
  tenant_id text NOT NULL,
  reservations integer NOT NULL DEFAULT 0,
  PRIMARY KEY (month_start, platform_id, tenant_id),
  CONSTRAINT live_search_use_month_start_check CHECK (EXTRACT(DAY FROM month_start) = 1),
  CONSTRAINT live_search_use_platform_id_check CHECK (btrim(platform_id) <> '' AND length(platform_id) <= 200),
  CONSTRAINT live_search_use_tenant_id_check CHECK (btrim(tenant_id) <> '' AND length(tenant_id) <= 200),
  CONSTRAINT live_search_use_reservations_check CHECK (reservations >= 0)
);

ALTER TABLE ${flyway:defaultSchema}.live_search_use ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.live_search_use FORCE ROW LEVEL SECURITY;

CREATE POLICY live_search_use_customer ON ${flyway:defaultSchema}.live_search_use TO providers_runtime
  USING (platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));

-- The count only goes up, and only by the admission: the role may read, make the month's row and raise its number.
GRANT SELECT, INSERT ON ${flyway:defaultSchema}.live_search_use TO providers_runtime;
GRANT UPDATE (reservations) ON ${flyway:defaultSchema}.live_search_use TO providers_runtime;

ALTER TABLE ${flyway:defaultSchema}.tavily_quota
  ADD COLUMN shared_reservations integer NOT NULL DEFAULT 0 CHECK (shared_reservations >= 0),
  ADD COLUMN reserved_reservations integer NOT NULL DEFAULT 0 CHECK (reserved_reservations >= 0);

-- The runtime role already holds SELECT, INSERT and UPDATE on the whole table.
