-- The role of the process that answers requests when it writes the Providers a search discovers or a person promotes.
-- It writes the keys of a Provider and nothing else: not the pipeline tables, not Mastra's, and no other table.
-- DELETE is part of it because a write releases the keys it moves or no longer claims.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'providers_catalog_writer') THEN
    CREATE ROLE providers_catalog_writer;
  END IF;
END;
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.provider_key TO providers_catalog_writer;
