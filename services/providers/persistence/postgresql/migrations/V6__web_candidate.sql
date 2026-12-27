-- What a search returned from the web, kept briefly so that a run can promote a page to a Provider by its id alone:
-- the page, the telephone, the title and the excerpt come from here, never from the run. A tenant sees only its own rows.
CREATE TABLE ${flyway:defaultSchema}.web_candidate (
  id uuid PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT web_candidate_application_id_check CHECK (btrim(application_id) <> '' AND length(application_id) <= 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT web_candidate_tenant_id_check CHECK (btrim(tenant_id) <> '' AND length(tenant_id) <= 200),
  url text NOT NULL CHECK (btrim(url) <> ''),
  phone text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{1,14}$'),
  title text NOT NULL,
  excerpt text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone NOT NULL
);

CREATE INDEX web_candidate_expires_at ON ${flyway:defaultSchema}.web_candidate (expires_at);

ALTER TABLE ${flyway:defaultSchema}.web_candidate ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS web_candidate_tenant ON ${flyway:defaultSchema}.web_candidate;
CREATE POLICY web_candidate_tenant ON ${flyway:defaultSchema}.web_candidate TO providers_runtime
  USING (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, DELETE ON ${flyway:defaultSchema}.web_candidate TO providers_runtime;
