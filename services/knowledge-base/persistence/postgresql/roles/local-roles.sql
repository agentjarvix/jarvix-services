-- Disposable local/test credentials only. Production sets its own passwords.
-- Migrations connect as the general role and assume knowledge_owner (application-access.sql).
CREATE ROLE jarvix_admin LOGIN PASSWORD 'jarvix_admin' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE knowledge_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE ROLE knowledge LOGIN PASSWORD 'knowledge' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;

CREATE DATABASE jarvix OWNER jarvix_admin;

\connect jarvix

\ir application-access.sql
