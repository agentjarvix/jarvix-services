-- Apply in the Finances database through the platform administrator after provisioning the application login, the
-- migration login and the non-login owner. This script never changes passwords.
DO $$
BEGIN
  IF current_database() <> 'finances' THEN
    RAISE EXCEPTION 'Finances grants require the finances database';
  END IF;
END;
$$;

ALTER ROLE finances_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE finances LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE finances_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the migration login may assume the owner (options=-c role=finances_owner). The owner can lift the isolation
-- between tenants, so the application login must never be granted it.
GRANT finances_owner TO finances_migrator WITH INHERIT FALSE, SET TRUE;

-- The migrations grant tables to this role, and the login receives them through it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'finances_runtime') THEN
    CREATE ROLE finances_runtime;
  END IF;
  ALTER ROLE finances_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
END;
$$;
GRANT finances_runtime TO finances WITH INHERIT TRUE, SET FALSE;

ALTER DATABASE finances OWNER TO finances_owner;
REVOKE CREATE ON DATABASE finances FROM PUBLIC, finances, finances_migrator;
GRANT CONNECT ON DATABASE finances TO finances, finances_migrator;

ALTER SCHEMA public OWNER TO finances_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO finances_runtime;
