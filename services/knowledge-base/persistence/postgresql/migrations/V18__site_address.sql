-- The addresses of one round of reading a site, so that a site bigger than one check is read to its end over several
-- checks and not from its first page again each time. A round starts when a check finds no row for the site and ends
-- when no row is unread; then the rows are deleted and the next round starts at the normal interval.
--
-- Created empty, so there is nothing to rewrite and nothing for row-level security to hide from this migration.
CREATE TABLE ${flyway:defaultSchema}.site_address (
  platform_id text NOT NULL DEFAULT nullif(current_setting('app.platform_id', true), '')
    CONSTRAINT site_address_platform_id_check CHECK (length(platform_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT site_address_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  source_id uuid NOT NULL,
  address text NOT NULL CONSTRAINT site_address_address_check CHECK (length(address) BETWEEN 1 AND 2000),
  -- Which kind of page it is: the origin, the path with each all-digit part as `*`, and the names of the query. Pages of
  -- one group take turns, so that an endless group (a calendar, a filter) cannot hold back the pages of the others.
  group_key text NOT NULL CONSTRAINT site_address_group_key_check CHECK (length(group_key) BETWEEN 1 AND 2000),
  depth integer NOT NULL CONSTRAINT site_address_depth_check CHECK (depth >= 0),
  -- The order in which the addresses were found.
  found_seq bigint GENERATED ALWAYS AS IDENTITY,
  read_at timestamp with time zone,
  -- The page is still there, read or not: it keeps answering when the round ends.
  seen boolean NOT NULL DEFAULT false,
  -- Whether the page said at least a few hundred characters that no other page of the site says; null when it has no
  -- word to say about it (an address that only led to another one). A group is left after a run of pages that bring none.
  brought_new boolean,
  PRIMARY KEY (source_id, address),
  CONSTRAINT site_address_source_fkey FOREIGN KEY (platform_id, tenant_id, source_id)
    REFERENCES ${flyway:defaultSchema}.source (platform_id, tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX site_address_unread_idx ON ${flyway:defaultSchema}.site_address (source_id, group_key, depth, found_seq)
  WHERE read_at IS NULL;
CREATE INDEX site_address_read_idx ON ${flyway:defaultSchema}.site_address (source_id, group_key, read_at DESC, found_seq DESC)
  WHERE read_at IS NOT NULL;

ALTER TABLE ${flyway:defaultSchema}.site_address ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${flyway:defaultSchema}.site_address FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ${flyway:defaultSchema}.site_address
  USING (platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''))
  WITH CHECK (platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), ''));
CREATE POLICY owner_access ON ${flyway:defaultSchema}.site_address TO knowledge_owner USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.site_address TO knowledge_runtime;
