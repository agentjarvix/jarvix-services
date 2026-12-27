-- What the application tells a call about its caller, kept so an alert reaches the people it is for in their own time
-- zone: the latest time zone of each person, and the latest members of each group. Both are as the application last
-- said them; a call that does not say leaves what is kept. Keyed by the application and the tenant together.

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.reminder_person_zone (
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT reminder_person_zone_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT reminder_person_zone_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  person_id text NOT NULL
    CONSTRAINT reminder_person_zone_person_id_check CHECK (length(person_id) BETWEEN 1 AND 200),
  time_zone text NOT NULL CONSTRAINT reminder_person_zone_time_zone_check CHECK (length(time_zone) BETWEEN 1 AND 100),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT reminder_person_zone_pkey PRIMARY KEY (application_id, tenant_id, person_id)
);

CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.reminder_group_member (
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT reminder_group_member_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT reminder_group_member_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  group_id text NOT NULL
    CONSTRAINT reminder_group_member_group_id_check CHECK (length(group_id) BETWEEN 1 AND 200),
  person_id text NOT NULL
    CONSTRAINT reminder_group_member_person_id_check CHECK (length(person_id) BETWEEN 1 AND 200),
  CONSTRAINT reminder_group_member_pkey PRIMARY KEY (application_id, tenant_id, group_id, person_id)
);
CREATE INDEX IF NOT EXISTS reminder_group_member_person_idx
  ON ${flyway:defaultSchema}.reminder_group_member (application_id, tenant_id, person_id);

ALTER TABLE ${flyway:defaultSchema}.reminder_person_zone ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.reminder_person_zone FORCE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.reminder_group_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.reminder_group_member FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['reminder_person_zone', 'reminder_group_member'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON ${flyway:defaultSchema}.%I', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON ${flyway:defaultSchema}.%I
      USING (application_id = nullif(current_setting(''app.application_id'', true), '''')
        AND tenant_id = nullif(current_setting(''app.tenant_id'', true), ''''))', name);
    EXECUTE format('DROP POLICY IF EXISTS owner_access ON ${flyway:defaultSchema}.%I', name);
    EXECUTE format('CREATE POLICY owner_access ON ${flyway:defaultSchema}.%I TO reminders_owner USING (true)', name);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.reminder_person_zone, ${flyway:defaultSchema}.reminder_group_member
  TO reminders_runtime;

-- Erase a person: as V1 did, and also what the application told about them.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_erase_person(erased_person_id text)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lists integer;
BEGIN
  DELETE FROM ${flyway:defaultSchema}.reminder_talk_alert
  WHERE recipient_id = erased_person_id OR target_person_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_alert WHERE recipient_id = erased_person_id AND notified_at IS NULL;
  DELETE FROM ${flyway:defaultSchema}.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'recipientId' = erased_person_id;
  UPDATE ${flyway:defaultSchema}.reminder SET assignee_id = NULL WHERE assignee_id = erased_person_id;
  UPDATE ${flyway:defaultSchema}.reminder
  SET alerts = COALESCE((SELECT jsonb_agg(alert.value ORDER BY alert.ordinality)
      FROM jsonb_array_elements(reminder.alerts) WITH ORDINALITY AS alert(value, ordinality)
      WHERE NOT (alert.value ->> 'kind' = 'WHEN_TALKING'
        AND (reminder.created_by_id = erased_person_id OR alert.value ->> 'targetPersonId' = erased_person_id))),
    '[]'::jsonb)
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(reminder.alerts) AS alert(value)
    WHERE alert.value ->> 'kind' = 'WHEN_TALKING'
      AND (reminder.created_by_id = erased_person_id OR alert.value ->> 'targetPersonId' = erased_person_id));
  UPDATE ${flyway:defaultSchema}.reminder SET created_by_id = NULL WHERE created_by_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_person_zone WHERE person_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_group_member WHERE person_id = erased_person_id;
  DELETE FROM ${flyway:defaultSchema}.reminder_list WHERE owner_kind = 'PERSON' AND owner_id = erased_person_id;
  GET DIAGNOSTICS lists = ROW_COUNT;
  RETURN lists;
END
$$;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_erase_person(text) TO reminders_runtime;
