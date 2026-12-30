-- A file sent by the person is a source with no address of its own: the application gives a link, valid for a day, from
-- which it is downloaded once. The link is kept only until then and is cleared when the file has been read (or has
-- ended in an error); a source that is never checked again has no next check.
ALTER TABLE ${flyway:defaultSchema}.source ADD COLUMN upload_link text;
ALTER TABLE ${flyway:defaultSchema}.source ADD CONSTRAINT source_upload_link_is_file
  CHECK (upload_link IS NULL OR kind = 'FILE');
ALTER TABLE ${flyway:defaultSchema}.source ALTER COLUMN next_check_at DROP NOT NULL;
