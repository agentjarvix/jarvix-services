-- Apply in the Jarvix database through the platform administrator after provisioning the application login, the
-- general role (jarvix_admin, the login Flyway runs as) and the non-login owner. This script never changes passwords.
-- The name of the database belongs to the deployment, so nothing here names it.
ALTER ROLE knowledge_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE knowledge LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the general role may assume the owner (options=-c role=knowledge_owner). The owner can lift the isolation
-- between tenants, so the application login must never be granted it.
GRANT knowledge_owner TO jarvix_admin WITH INHERIT FALSE, SET TRUE;

-- The migrations grant tables to this role, and the login receives them through it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'knowledge_runtime') THEN
    CREATE ROLE knowledge_runtime;
  END IF;
  ALTER ROLE knowledge_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
END;
$$;
GRANT knowledge_runtime TO knowledge WITH INHERIT TRUE, SET FALSE;

-- Flyway keeps the history in this schema and does not create it.
CREATE SCHEMA IF NOT EXISTS services_knowledge AUTHORIZATION knowledge_owner;
REVOKE ALL ON SCHEMA services_knowledge FROM PUBLIC;
GRANT USAGE ON SCHEMA services_knowledge TO knowledge_runtime;

DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC, knowledge', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO knowledge, jarvix_admin', current_database());
  -- public holds only the extensions.
  EXECUTE format('ALTER ROLE knowledge IN DATABASE %I SET search_path = services_knowledge, public', current_database());
END;
$$;
