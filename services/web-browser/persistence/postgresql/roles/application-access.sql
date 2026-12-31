-- Apply in the Jarvix database through the platform administrator after provisioning the application login, the
-- general role (jarvix_admin, the login Flyway runs as) and the non-login owner. This script never changes passwords.
-- The name of the database belongs to the deployment, so nothing here names it.
ALTER ROLE web_browser_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE web_browser LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the general role may assume the owner (options=-c role=web_browser_owner). The owner can lift the isolation
-- between tenants, so the application login must never be granted it.
GRANT web_browser_owner TO jarvix_admin WITH INHERIT FALSE, SET TRUE;

-- The migrations grant tables to this role, and the login receives them through it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'web_browser_runtime') THEN
    CREATE ROLE web_browser_runtime;
  END IF;
  ALTER ROLE web_browser_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
END;
$$;
GRANT web_browser_runtime TO web_browser WITH INHERIT TRUE, SET FALSE;

-- Flyway keeps the history in this schema and does not create it.
CREATE SCHEMA IF NOT EXISTS services_web_browser AUTHORIZATION web_browser_owner;
REVOKE ALL ON SCHEMA services_web_browser FROM PUBLIC;
GRANT USAGE ON SCHEMA services_web_browser TO web_browser_runtime;

DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC, web_browser', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO web_browser, jarvix_admin', current_database());
  EXECUTE format('ALTER ROLE web_browser IN DATABASE %I SET search_path = services_web_browser', current_database());
END;
$$;
