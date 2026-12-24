-- Apply in the Cities database through the platform administrator after provisioning the reader, loader and
-- migration logins and the non-login owner. This script never changes passwords.
DO $$
BEGIN
  IF current_database() <> 'cities' THEN
    RAISE EXCEPTION 'Cities grants require the cities database';
  END IF;
END;
$$;

ALTER ROLE cities_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE cities LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE cities_loader_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE cities_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the migration login may assume the owner (options=-c role=cities_owner).
GRANT cities_owner TO cities_migrator WITH INHERIT FALSE, SET TRUE;

-- The migrations grant tables to these roles, and a login receives them through its role: cities answers lookups
-- and cities_loader_login loads releases.
DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY['cities_reader', 'cities_loader'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = group_role) THEN
      EXECUTE format('CREATE ROLE %I', group_role);
    END IF;
    EXECUTE format('ALTER ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', group_role);
  END LOOP;
END;
$$;
GRANT cities_reader TO cities WITH INHERIT TRUE, SET FALSE;
GRANT cities_loader TO cities_loader_login WITH INHERIT TRUE, SET FALSE;

ALTER DATABASE cities OWNER TO cities_owner;
REVOKE CREATE ON DATABASE cities FROM PUBLIC, cities, cities_loader_login, cities_migrator;
GRANT CONNECT ON DATABASE cities TO cities, cities_loader_login, cities_migrator;

ALTER SCHEMA public OWNER TO cities_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cities_reader, cities_loader;

-- The owner cannot create this untrusted extension. Created by the administrator, its functions stay executable
-- by the logins.
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
