-- A note may take the place of what a passage says: the owner corrects a statement, and the document stays as it is. The
-- note names the passage by its key, with the document in it, and the version the owner read. Whether that passage still
-- says the same is worked out when it is read, never kept here.
ALTER TABLE ${flyway:defaultSchema}.source ADD COLUMN replaces_key text
  CONSTRAINT source_replaces_key_check CHECK (length(replaces_key) BETWEEN 1 AND 600);
ALTER TABLE ${flyway:defaultSchema}.source ADD COLUMN replaces_version integer
  CONSTRAINT source_replaces_version_check CHECK (replaces_version >= 1);
ALTER TABLE ${flyway:defaultSchema}.source ADD CONSTRAINT source_replaces_is_note
  CHECK ((replaces_key IS NULL) = (replaces_version IS NULL) AND (replaces_key IS NULL OR kind = 'NOTE'));
-- A search asks, for each passage it found, which notes take its place.
CREATE INDEX source_replaces_idx ON ${flyway:defaultSchema}.source (application_id, tenant_id, replaces_key)
  WHERE replaces_key IS NOT NULL AND removed_at IS NULL;

-- The page of the file where a passage starts. Null for what has no pages, and for a file read before this.
ALTER TABLE ${flyway:defaultSchema}.passage ADD COLUMN page integer
  CONSTRAINT passage_page_check CHECK (page >= 1);
