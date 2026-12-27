-- What each tenant's Cases say of a Provider, and the Providers a person or a group no longer wants.
--
-- A transaction names whom it acts for in app.application_id and app.tenant_id. Without them no row is visible. The
-- application, the tenant, the person and the group are the application's own ids, kept as text: nothing here knows
-- who they are, and no id is ever read as a uuid or joined to an earlier id of the same person.
--
-- One row per Case and Provider holds the latest outcome, whether the Case selected the Provider, how the contact
-- went and what its reply said of the contact itself. The cross-tenant function at the end is the only way another
-- tenant's rows are read, and it returns bare counts.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'providers_runtime') THEN
    CREATE ROLE providers_runtime;
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.provider_history (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT provider_history_application_id_check CHECK (btrim(application_id) <> '' AND length(application_id) <= 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT provider_history_tenant_id_check CHECK (btrim(tenant_id) <> '' AND length(tenant_id) <= 200),
  case_reference text NOT NULL
    CONSTRAINT provider_history_case_reference_check CHECK (btrim(case_reference) <> '' AND length(case_reference) <= 200),
  provider_id uuid NOT NULL,
  -- The owner of the Case: one person or one group.
  person_id text CONSTRAINT provider_history_person_id_check CHECK (btrim(person_id) <> '' AND length(person_id) <= 200),
  group_id text CONSTRAINT provider_history_group_id_check CHECK (btrim(group_id) <> '' AND length(group_id) <= 200),
  result text CONSTRAINT provider_history_result_check CHECK (result IN ('RESOLVED', 'FAILED', 'CANCELLED')),
  selected boolean NOT NULL DEFAULT false,
  contact_replied boolean,
  contact_first_reply_minutes integer CONSTRAINT provider_history_first_reply_check CHECK (contact_first_reply_minutes >= 0),
  contact_outcome text CONSTRAINT provider_history_contact_outcome_check
    CHECK (contact_outcome IN ('CLOSED', 'WRONG_NUMBER', 'REFUSED')),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT provider_history_owner_check CHECK ((person_id IS NULL) <> (group_id IS NULL)),
  CONSTRAINT provider_history_contact_check CHECK (
    (contact_replied IS NOT NULL OR (contact_first_reply_minutes IS NULL AND contact_outcome IS NULL))
    AND (contact_first_reply_minutes IS NULL OR contact_replied)),
  CONSTRAINT provider_history_case_provider_key UNIQUE (application_id, tenant_id, case_reference, provider_id)
);
CREATE INDEX IF NOT EXISTS provider_history_person_idx
  ON ${flyway:defaultSchema}.provider_history (application_id, tenant_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS provider_history_group_idx
  ON ${flyway:defaultSchema}.provider_history (application_id, tenant_id, group_id) WHERE group_id IS NOT NULL;
-- Every search reads the Providers a contact found closed or not theirs.
CREATE INDEX IF NOT EXISTS provider_history_excluded_provider_idx
  ON ${flyway:defaultSchema}.provider_history (provider_id) WHERE contact_outcome IN ('CLOSED', 'WRONG_NUMBER');

-- The Providers a person or a group prefers or avoids.
CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.provider_preference (
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT provider_preference_application_id_check CHECK (btrim(application_id) <> '' AND length(application_id) <= 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT provider_preference_tenant_id_check CHECK (btrim(tenant_id) <> '' AND length(tenant_id) <= 200),
  owner_id text NOT NULL
    CONSTRAINT provider_preference_owner_id_check CHECK (btrim(owner_id) <> '' AND length(owner_id) <= 200),
  owner_kind text NOT NULL CONSTRAINT provider_preference_owner_kind_check CHECK (owner_kind IN ('PERSON', 'GROUP')),
  provider_id uuid NOT NULL,
  preference text NOT NULL CONSTRAINT provider_preference_value_check CHECK (preference IN ('PREFER', 'AVOID')),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (application_id, tenant_id, owner_kind, owner_id, provider_id)
);

ALTER TABLE ${flyway:defaultSchema}.provider_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.provider_preference ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_history_tenant ON ${flyway:defaultSchema}.provider_history;
CREATE POLICY provider_history_tenant ON ${flyway:defaultSchema}.provider_history TO providers_runtime
  USING (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));
DROP POLICY IF EXISTS provider_preference_tenant ON ${flyway:defaultSchema}.provider_preference;
CREATE POLICY provider_preference_tenant ON ${flyway:defaultSchema}.provider_preference TO providers_runtime
  USING (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (application_id = nullif(current_setting('app.application_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.provider_history, ${flyway:defaultSchema}.provider_preference TO providers_runtime;

/**
 * What the Cases outside the requester's audience say about each Provider, across every application and tenant: bare
 * counts that break a ranking tie, resolved and failed by the latest outcome of a Case, and whether any contact found
 * the Provider closed or not theirs. The requester's own Cases, and those of the Group named, are left out of the
 * counts. It returns no application, tenant, person, date or Case. Only the person and the group the caller acts
 * for in this tenant can be named.
 */
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.provider_anonymous_history(requested_person_id text, requested_group_id text)
RETURNS TABLE (provider_id uuid, resolved bigint, failed bigint, closed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT history.provider_id,
      count(*) FILTER (WHERE history.result = 'RESOLVED' AND NOT history.own),
      count(*) FILTER (WHERE history.result = 'FAILED' AND NOT history.own),
      COALESCE(bool_or(history.contact_outcome IN ('CLOSED', 'WRONG_NUMBER')), false)
    FROM (SELECT item.provider_id, item.result, item.contact_outcome,
        COALESCE(item.application_id = nullif(current_setting('app.application_id', true), '')
          AND item.tenant_id = nullif(current_setting('app.tenant_id', true), '')
          AND (item.person_id = requested_person_id OR item.group_id = requested_group_id), false) AS own
      FROM ${flyway:defaultSchema}.provider_history item) history
    WHERE current_setting('app.application_id', true) <> '' AND current_setting('app.tenant_id', true) <> ''
    GROUP BY history.provider_id
    HAVING count(*) FILTER (WHERE history.result IN ('RESOLVED', 'FAILED') AND NOT history.own) > 0
      OR bool_or(history.contact_outcome IN ('CLOSED', 'WRONG_NUMBER'));
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.provider_anonymous_history(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.provider_anonymous_history(text, text) TO providers_runtime;
