-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the migration login and assume providers_owner (application-access.sql).
CREATE ROLE providers_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE providers LOGIN PASSWORD 'providers' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE providers_catalog_writer_login LOGIN PASSWORD 'providers_catalog_writer_login' NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE;
CREATE ROLE providers_loader_login LOGIN PASSWORD 'providers_loader_login' NOSUPERUSER NOBYPASSRLS NOCREATEDB
  NOCREATEROLE;
CREATE ROLE providers_migrator LOGIN PASSWORD 'providers_migrator' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE providers OWNER providers_owner;

\connect providers

\ir application-access.sql
