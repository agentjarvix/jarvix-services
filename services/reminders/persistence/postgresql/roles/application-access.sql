-- Apply in the Reminders database through the platform administrator after provisioning the application login, the
-- migration login and the non-login owner. This script never changes passwords.
DO $$
BEGIN
  IF current_database() <> 'reminders' THEN
    RAISE EXCEPTION 'Reminders grants require the reminders database';
  END IF;
END;
$$;

ALTER ROLE reminders_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE reminders LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE reminders_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the migration login may assume the owner (options=-c role=reminders_owner). The owner can lift the isolation
-- between tenants, so the application login must never be granted it.
GRANT reminders_owner TO reminders_migrator WITH INHERIT FALSE, SET TRUE;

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

ALTER DATABASE reminders OWNER TO reminders_owner;
REVOKE CREATE ON DATABASE reminders FROM PUBLIC, reminders, reminders_migrator;
GRANT CONNECT ON DATABASE reminders TO reminders, reminders_migrator;

ALTER SCHEMA public OWNER TO reminders_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO reminders_runtime;
