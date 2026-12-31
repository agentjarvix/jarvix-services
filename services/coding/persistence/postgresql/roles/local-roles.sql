-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the general role and assume coding_owner (application-access.sql).
CREATE ROLE jarvix_admin LOGIN PASSWORD 'jarvix_admin' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE coding_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE coding LOGIN PASSWORD 'coding' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE jarvix OWNER jarvix_admin;

\connect jarvix

\ir application-access.sql
