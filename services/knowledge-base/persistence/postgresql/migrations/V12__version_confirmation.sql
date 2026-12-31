-- What was read behind a sign-in answers only after somebody of the customer confirms it, or when the owner's guidance
-- said that it may be used right away. The version says who confirmed it, when, and which guidance allowed it, by the
-- digest of its text and never the text.
-- An empty `confirmed_at` says only that the version waits. Everything else has the moment by itself: what was here
-- already, and what is written by the version of the service before this one.
ALTER TABLE ${flyway:defaultSchema}.document_version
  ADD COLUMN confirmed_at timestamp with time zone DEFAULT now(),
  ADD COLUMN confirmed_by text
    CONSTRAINT document_version_confirmed_by_check CHECK (length(confirmed_by) BETWEEN 1 AND 200),
  ADD COLUMN guidance_digest text
    CONSTRAINT document_version_guidance_digest_check CHECK (guidance_digest ~ '^[0-9a-f]{64}$');
-- A version that waits is closed, so nothing that reads the version in force can answer with it.
ALTER TABLE ${flyway:defaultSchema}.document_version ADD CONSTRAINT document_version_waits_closed
  CHECK (confirmed_at IS NOT NULL OR (closed_at IS NOT NULL AND confirmed_by IS NULL AND guidance_digest IS NULL));
-- Either a person confirmed it or the guidance allowed it.
ALTER TABLE ${flyway:defaultSchema}.document_version ADD CONSTRAINT document_version_one_confirmation
  CHECK (confirmed_by IS NULL OR guidance_digest IS NULL);
-- One at most waits for each document: the newest reading.
CREATE UNIQUE INDEX document_version_waits_idx ON ${flyway:defaultSchema}.document_version (document_id)
  WHERE confirmed_at IS NULL;
