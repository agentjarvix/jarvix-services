-- The monthly counts of the two paid live sources. They are the service's, not a tenant's, so they carry no tenant
-- columns and no row-level security. Each call counts one reservation: a Case operation may search each source again.
CREATE TABLE ${flyway:defaultSchema}.google_places_quota_reservation (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  month_start date NOT NULL CHECK (EXTRACT(DAY FROM month_start) = 1)
);

CREATE INDEX google_places_quota_reservation_month_start_idx
  ON ${flyway:defaultSchema}.google_places_quota_reservation (month_start);

CREATE TABLE ${flyway:defaultSchema}.tavily_quota (
  month_start date PRIMARY KEY,
  reservations integer NOT NULL CHECK (reservations BETWEEN 0 AND 1000),
  provider_exhausted boolean NOT NULL DEFAULT false,
  CHECK (EXTRACT(DAY FROM month_start) = 1)
);

GRANT SELECT, INSERT ON ${flyway:defaultSchema}.google_places_quota_reservation TO providers_runtime;
GRANT SELECT, INSERT, UPDATE ON ${flyway:defaultSchema}.tavily_quota TO providers_runtime;
