-- Apply in the Jarvix database through the platform administrator after provisioning the application login, the
-- general role (jarvix_admin, the login Flyway runs as) and the non-login owner. This script never changes passwords.
-- The name of the database belongs to the deployment, so nothing here names it.
ALTER ROLE coding_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE coding LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the general role may assume the owner (options=-c role=coding_owner). The owner can lift the isolation
-- between tenants, so the application login must never be granted it.
GRANT coding_owner TO jarvix_admin WITH INHERIT FALSE, SET TRUE;

-- The migrations grant tables to this role, and the login receives them through it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'coding_runtime') THEN
    CREATE ROLE coding_runtime;
  END IF;
  ALTER ROLE coding_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
END;
$$;
GRANT coding_runtime TO coding WITH INHERIT TRUE, SET FALSE;

-- Flyway keeps the history in this schema and does not create it.
CREATE SCHEMA IF NOT EXISTS services_coding AUTHORIZATION coding_owner;
REVOKE ALL ON SCHEMA services_coding FROM PUBLIC;
GRANT USAGE ON SCHEMA services_coding TO coding_runtime;

DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC, coding', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO coding, jarvix_admin', current_database());
  -- public holds only the extensions.
  EXECUTE format('ALTER ROLE coding IN DATABASE %I SET search_path = services_coding, public', current_database());
END;
$$;
