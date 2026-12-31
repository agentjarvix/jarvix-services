-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the general role and assume web_browser_owner (application-access.sql).
CREATE ROLE jarvix_admin LOGIN PASSWORD 'jarvix_admin' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE web_browser_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE web_browser LOGIN PASSWORD 'web_browser' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE jarvix OWNER jarvix_admin;

\connect jarvix

\ir application-access.sql
