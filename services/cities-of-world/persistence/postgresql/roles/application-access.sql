-- Apply in the Jarvix database through the platform administrator after provisioning the reader and loader logins,
-- the general role (jarvix_admin, the login Flyway runs as) and the non-login owner. This script never changes
-- passwords. The name of the database belongs to the deployment, so nothing here names it.
ALTER ROLE cities_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE cities LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
ALTER ROLE cities_loader_login LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
-- Only the general role may assume the owner (options=-c role=cities_owner).
GRANT cities_owner TO jarvix_admin WITH INHERIT FALSE, SET TRUE;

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

-- Flyway keeps the history in this schema and does not create it.
CREATE SCHEMA IF NOT EXISTS services_cities AUTHORIZATION cities_owner;
REVOKE ALL ON SCHEMA services_cities FROM PUBLIC;
GRANT USAGE ON SCHEMA services_cities TO cities_reader, cities_loader;

DO $$
DECLARE
  login text;
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM PUBLIC, cities, cities_loader_login', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO cities, cities_loader_login, jarvix_admin', current_database());
  -- public holds only the extensions: PostGIS's functions and types are there.
  FOREACH login IN ARRAY ARRAY['cities', 'cities_loader_login'] LOOP
    EXECUTE format('ALTER ROLE %I IN DATABASE %I SET search_path = services_cities, public', login, current_database());
  END LOOP;
END;
$$;

-- The owner cannot create this untrusted extension. Created by the administrator, its functions stay executable
-- by the logins.
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
GRANT USAGE ON SCHEMA public TO cities_reader, cities_loader;
