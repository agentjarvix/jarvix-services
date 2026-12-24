-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the migration login and assume reminders_owner (application-access.sql).
CREATE ROLE reminders_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE reminders LOGIN PASSWORD 'reminders' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE reminders_migrator LOGIN PASSWORD 'reminders_migrator' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE reminders OWNER reminders_owner;

\connect reminders

\ir application-access.sql
