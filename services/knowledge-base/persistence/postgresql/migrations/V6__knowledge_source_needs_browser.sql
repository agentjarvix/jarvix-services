-- A site that came almost empty the simple way and was read with the Web Browser is marked, so that its next pages go
-- straight to the browser. It is a fact about the site, kept on its source.
ALTER TABLE ${flyway:defaultSchema}.source ADD COLUMN needs_browser boolean NOT NULL DEFAULT false;
