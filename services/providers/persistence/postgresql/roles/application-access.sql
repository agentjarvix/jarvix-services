-- Apply in the Jarvix database through the platform administrator after provisioning the application, loader and
-- catalog writer logins, the general role (jarvix_admin, the login Flyway runs as) and the non-login owner. This
-- script never changes passwords. The name of the database belongs to the deployment, so nothing here names it.

ALTER ROLE providers_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE providers LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE providers_catalog_writer_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE providers_loader_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the general role may assume the owner (options=-c role=providers_owner).
GRANT providers_owner TO jarvix_admin WITH INHERIT FALSE, SET TRUE;

-- The migrations grant tables to these roles, and a login receives them through its role: providers answers lookups
-- and keeps the history of each tenant, and providers_loader_login loads releases.
DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY['providers_reader', 'providers_loader', 'providers_runtime', 'providers_catalog_writer'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = group_role) THEN
      EXECUTE format('CREATE ROLE %I', group_role);
    END IF;
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', group_role);
  END LOOP;
END;
$$;
GRANT providers_reader, providers_runtime TO providers WITH INHERIT TRUE, SET FALSE;
GRANT providers_loader TO providers_loader_login WITH INHERIT TRUE, SET FALSE;
GRANT providers_catalog_writer TO providers_catalog_writer_login WITH INHERIT TRUE, SET FALSE;

-- Flyway keeps the history in this schema and does not create it.
CREATE SCHEMA IF NOT EXISTS services_providers AUTHORIZATION providers_owner;
REVOKE ALL ON SCHEMA services_providers FROM PUBLIC;
GRANT USAGE ON SCHEMA services_providers TO providers_reader, providers_loader, providers_runtime, providers_catalog_writer;

DO $$
DECLARE
  login text;
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC, providers, providers_catalog_writer_login, providers_loader_login', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO providers, providers_catalog_writer_login, providers_loader_login, jarvix_admin', current_database());
  -- public holds only the extensions.
  FOREACH login IN ARRAY ARRAY['providers', 'providers_catalog_writer_login', 'providers_loader_login'] LOOP
    EXECUTE format('ALTER ROLE %I IN DATABASE %I SET search_path = services_providers, public', login, current_database());
  END LOOP;
END;
$$;
