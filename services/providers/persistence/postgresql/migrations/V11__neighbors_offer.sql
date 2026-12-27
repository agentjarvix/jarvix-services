-- The last search of a work that offered the question about the neighboring cities, with the message of the person
-- that woke the call. A wider search is honored only when a later call carries another message: the person wrote
-- after the question. A work has at most one row, and a tenant sees only its own.
CREATE TABLE ${flyway:defaultSchema}.neighbors_offer (
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT neighbors_offer_application_id_check CHECK (btrim(application_id) <> '' AND length(application_id) <= 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT neighbors_offer_tenant_id_check CHECK (btrim(tenant_id) <> '' AND length(tenant_id) <= 200),
  work_reference text NOT NULL CHECK (btrim(work_reference) <> '' AND length(work_reference) <= 200),
  -- The message of the call that offered the question; null when that call carried none, as a timer's does.
  message_id text CHECK (message_id IS NULL OR (btrim(message_id) <> '' AND length(message_id) <= 200)),
  offered_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (application_id, tenant_id, work_reference)
);

ALTER TABLE ${flyway:defaultSchema}.neighbors_offer ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS neighbors_offer_tenant ON ${flyway:defaultSchema}.neighbors_offer;
CREATE POLICY neighbors_offer_tenant ON ${flyway:defaultSchema}.neighbors_offer TO providers_runtime
  USING (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.neighbors_offer TO providers_runtime;
