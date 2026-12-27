-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the general role and assume providers_owner (application-access.sql).
CREATE ROLE jarvix_admin LOGIN PASSWORD 'jarvix_admin' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE providers_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE providers LOGIN PASSWORD 'providers' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE providers_catalog_writer_login LOGIN PASSWORD 'providers_catalog_writer_login' NOSUPERUSER NOBYPASSRLS
  NOCREATEDB NOCREATEROLE;
CREATE ROLE providers_loader_login LOGIN PASSWORD 'providers_loader_login' NOSUPERUSER NOBYPASSRLS NOCREATEDB
  NOCREATEROLE;

CREATE DATABASE jarvix OWNER jarvix_admin;

\connect jarvix

\ir application-access.sql
