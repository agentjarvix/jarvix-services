-- The identity keys of each Provider: its phone keys and its source identifiers. A key names one Provider, so two
-- writers that meet on a key serialize on its row while every other Provider write runs in parallel.
DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY['providers_reader', 'providers_loader'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = group_role) THEN
      EXECUTE format('CREATE ROLE %I', group_role);
    END IF;
  END LOOP;
END;
$$;

CREATE TABLE ${flyway:defaultSchema}.provider_key (
  key text PRIMARY KEY CHECK (key ~ '^(phone|id):.+'),
  provider_id uuid NOT NULL
);

CREATE INDEX provider_key_provider_id ON ${flyway:defaultSchema}.provider_key (provider_id);

GRANT SELECT ON ${flyway:defaultSchema}.provider_key TO providers_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.provider_key TO providers_loader;
