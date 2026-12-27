-- Apply in the Jarvix database through the platform administrator after provisioning the application login, the
-- general role (jarvix_admin, the login Flyway runs as) and the non-login owner. This script never changes passwords.
-- The name of the database belongs to the deployment, so nothing here names it.
ALTER ROLE reminders_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE reminders LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the general role may assume the owner (options=-c role=reminders_owner). The owner can lift the isolation
-- between tenants, so the application login must never be granted it.
GRANT reminders_owner TO jarvix_admin WITH INHERIT FALSE, SET TRUE;

-- The migrations grant tables to this role, and the login receives them through it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reminders_runtime') THEN
    CREATE ROLE reminders_runtime;
  END IF;
  ALTER ROLE reminders_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
END;
$$;
GRANT reminders_runtime TO reminders WITH INHERIT TRUE, SET FALSE;

-- Flyway keeps the history in this schema and does not create it.
CREATE SCHEMA IF NOT EXISTS services_reminders AUTHORIZATION reminders_owner;
REVOKE ALL ON SCHEMA services_reminders FROM PUBLIC;
GRANT USAGE ON SCHEMA services_reminders TO reminders_runtime;

DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC, reminders', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO reminders, jarvix_admin', current_database());
  -- public holds only the extensions.
  EXECUTE format('ALTER ROLE reminders IN DATABASE %I SET search_path = services_reminders, public', current_database());
END;
$$;
