-- The pages of a site that the platform reads for its customer, and what a person said about each one that waited.
--
-- A page may be refused: it stays closed and never answers, and is kept so that the same text read again asks nobody.
ALTER TABLE ${flyway:defaultSchema}.document_version
  ADD COLUMN refused_at timestamp with time zone,
  -- Who refused it, as the platform knows them: erasing the person takes the name away and the refusal stays.
  ADD COLUMN refused_by text CONSTRAINT document_version_refused_by_check CHECK (length(refused_by) BETWEEN 1 AND 200),
  ADD CONSTRAINT document_version_refused_closed
    CHECK (refused_at IS NULL OR (closed_at IS NOT NULL AND confirmed_at IS NULL)),
  ADD CONSTRAINT document_version_refused_by_someone CHECK (refused_by IS NULL OR refused_at IS NOT NULL);

-- One reading of a document waits at a time, and one that was refused does not wait.
DROP INDEX ${flyway:defaultSchema}.document_version_waits_idx;
CREATE UNIQUE INDEX document_version_waits_idx ON ${flyway:defaultSchema}.document_version (document_id)
  WHERE confirmed_at IS NULL AND refused_at IS NULL;

-- Whether a site that the platform reads is behind a sign-in, so that its pages wait. Null for every other source. This
-- service never reads such a site itself, so it has no next check.
ALTER TABLE ${flyway:defaultSchema}.source
  ADD COLUMN site_has_sign_in boolean,
  ADD CONSTRAINT source_site_read_by_platform
    CHECK (site_has_sign_in IS NULL OR (kind = 'SITE' AND next_check_at IS NULL));
