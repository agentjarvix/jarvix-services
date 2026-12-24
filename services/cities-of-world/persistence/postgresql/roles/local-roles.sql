-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the migration login and assume cities_owner (application-access.sql).
CREATE ROLE cities_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE cities LOGIN PASSWORD 'cities' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE cities_loader_login LOGIN PASSWORD 'cities_loader_login' NOSUPERUSER NOBYPASSRLS NOCREATEDB
  NOCREATEROLE;
CREATE ROLE cities_migrator LOGIN PASSWORD 'cities_migrator' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE cities OWNER cities_owner;

\connect cities

\ir application-access.sql
