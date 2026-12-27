-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the general role and assume reminders_owner (application-access.sql).
CREATE ROLE jarvix_admin LOGIN PASSWORD 'jarvix_admin' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE reminders_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE reminders LOGIN PASSWORD 'reminders' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE jarvix OWNER jarvix_admin;

\connect jarvix

\ir application-access.sql
