-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the general role and assume cities_owner (application-access.sql).
CREATE ROLE jarvix_admin LOGIN PASSWORD 'jarvix_admin' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE cities_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE cities LOGIN PASSWORD 'cities' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE cities_loader_login LOGIN PASSWORD 'cities_loader_login' NOSUPERUSER NOBYPASSRLS NOCREATEDB
  NOCREATEROLE;

CREATE DATABASE jarvix OWNER jarvix_admin;

\connect jarvix

\ir application-access.sql
