-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the migration login and assume finances_owner (application-access.sql).
CREATE ROLE finances_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE finances LOGIN PASSWORD 'finances' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE finances_migrator LOGIN PASSWORD 'finances_migrator' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE finances OWNER finances_owner;

\connect finances

\ir application-access.sql
