-- Apply in the Providers database through the platform administrator after provisioning the reader, loader and
-- migration logins and the non-login owner. This script never changes passwords.
DO $$
BEGIN
  IF current_database() <> 'providers' THEN
    RAISE EXCEPTION 'Providers grants require the providers database';
  END IF;
END;
$$;

ALTER ROLE providers_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE providers LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE providers_catalog_writer_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE providers_loader_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE providers_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the migration login may assume the owner (options=-c role=providers_owner).
GRANT providers_owner TO providers_migrator WITH INHERIT FALSE, SET TRUE;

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

ALTER DATABASE providers OWNER TO providers_owner;
REVOKE CREATE ON DATABASE providers FROM PUBLIC, providers, providers_catalog_writer_login, providers_loader_login, providers_migrator;
GRANT CONNECT ON DATABASE providers TO providers, providers_catalog_writer_login, providers_loader_login, providers_migrator;

ALTER SCHEMA public OWNER TO providers_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO providers_reader, providers_loader, providers_runtime, providers_catalog_writer;

