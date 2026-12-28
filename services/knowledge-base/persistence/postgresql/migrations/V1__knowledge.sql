-- Knowledge Base: what a business has written, kept as sources, their documents and versions, and the passages that
-- answer a question. A transaction names whom it acts for in app.application_id and app.tenant_id. Without them no row
-- is visible. The search is by words, in the language of each source, with accents ignored; the tools hide that.
--
-- It needs the `unaccent` extension in the database: it is installed there by whoever runs the database, and the
-- text search configurations below are made with it.

CREATE TEXT SEARCH CONFIGURATION ${flyway:defaultSchema}.portuguese_unaccent (COPY = pg_catalog.portuguese);
ALTER TEXT SEARCH CONFIGURATION ${flyway:defaultSchema}.portuguese_unaccent
  ALTER MAPPING FOR hword, hword_part, word WITH public.unaccent, portuguese_stem;
CREATE TEXT SEARCH CONFIGURATION ${flyway:defaultSchema}.english_unaccent (COPY = pg_catalog.english);
ALTER TEXT SEARCH CONFIGURATION ${flyway:defaultSchema}.english_unaccent
  ALTER MAPPING FOR hword, hword_part, word WITH public.unaccent, english_stem;
CREATE TEXT SEARCH CONFIGURATION ${flyway:defaultSchema}.simple_unaccent (COPY = pg_catalog.simple);
ALTER TEXT SEARCH CONFIGURATION ${flyway:defaultSchema}.simple_unaccent
  ALTER MAPPING FOR hword, hword_part, word WITH public.unaccent, simple;

-- What the customer gave: a site, a file or a short note. The tenant is here only; everything below belongs to a source.
CREATE TABLE ${flyway:defaultSchema}.source (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT source_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT source_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  kind text NOT NULL CONSTRAINT source_kind_check CHECK (kind IN ('SITE', 'FILE', 'NOTE')),
  address text NOT NULL CONSTRAINT source_address_check CHECK (length(address) BETWEEN 1 AND 2000),
  language text NOT NULL CONSTRAINT source_language_check CHECK (language IN ('portuguese', 'english', 'simple')),
  check_interval_seconds integer NOT NULL DEFAULT 86400
    CONSTRAINT source_check_interval_check CHECK (check_interval_seconds >= 60),
  next_check_at timestamp with time zone NOT NULL DEFAULT now(),
  last_checked_at timestamp with time zone,
  last_error text,
  -- For a note: the person who said it, as the application knows them, so erasing the person erases the note.
  said_by_id text CONSTRAINT source_said_by_id_check CHECK (length(said_by_id) BETWEEN 1 AND 200),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT source_scope_id_key UNIQUE (application_id, tenant_id, id),
  CONSTRAINT source_note_check CHECK (kind = 'NOTE' OR said_by_id IS NULL)
);
CREATE UNIQUE INDEX source_address_idx ON ${flyway:defaultSchema}.source (application_id, tenant_id, kind, address);
CREATE INDEX source_due_idx ON ${flyway:defaultSchema}.source (next_check_at);

-- A page, a file or a note of a source. Its id is what the agent sees in a passage's key, and it never holds the tenant.
CREATE TABLE ${flyway:defaultSchema}.document (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), ''),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  source_id uuid NOT NULL,
  address text NOT NULL CONSTRAINT document_address_check CHECK (length(address) BETWEEN 1 AND 2000),
  title text,
  removed_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT document_source_fkey FOREIGN KEY (application_id, tenant_id, source_id)
    REFERENCES ${flyway:defaultSchema}.source (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT document_scope_id_key UNIQUE (application_id, tenant_id, id)
);
CREATE UNIQUE INDEX document_address_idx ON ${flyway:defaultSchema}.document (source_id, address);

-- One reading of a document. A new version closes the old one and never erases it; only the open one answers. The hash
-- is of the normalized text, so a date or a banner in the page does not make a version.
CREATE TABLE ${flyway:defaultSchema}.document_version (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), ''),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  document_id uuid NOT NULL,
  number integer NOT NULL CONSTRAINT document_version_number_check CHECK (number >= 1),
  text_hash text NOT NULL,
  fetched_at timestamp with time zone NOT NULL DEFAULT now(),
  closed_at timestamp with time zone,
  -- Text that came from a scanned page, so the agent can say that it may need checking.
  scanned boolean NOT NULL DEFAULT false,
  CONSTRAINT document_version_document_fkey FOREIGN KEY (application_id, tenant_id, document_id)
    REFERENCES ${flyway:defaultSchema}.document (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT document_version_scope_id_key UNIQUE (application_id, tenant_id, id),
  CONSTRAINT document_version_number_key UNIQUE (document_id, number)
);
CREATE UNIQUE INDEX document_version_open_idx ON ${flyway:defaultSchema}.document_version (document_id)
  WHERE closed_at IS NULL;

-- The original of a version, apart so that keeping it for less time never touches the passages.
CREATE TABLE ${flyway:defaultSchema}.document_original (
  version_id uuid PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), ''),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  content_type text NOT NULL,
  content bytea NOT NULL,
  CONSTRAINT document_original_version_fkey FOREIGN KEY (application_id, tenant_id, version_id)
    REFERENCES ${flyway:defaultSchema}.document_version (application_id, tenant_id, id) ON DELETE CASCADE
);

-- A part of a document, divided by its own structure. `path` is the structural path (art-5/par-2), the same in every
-- version of the document, so a link survives a new version. `parent_path` makes the chain of headings.
CREATE TABLE ${flyway:defaultSchema}.passage (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), ''),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  version_id uuid NOT NULL,
  document_id uuid NOT NULL,
  path text NOT NULL CONSTRAINT passage_path_check CHECK (length(path) BETWEEN 1 AND 500),
  parent_path text,
  ordinal integer NOT NULL CONSTRAINT passage_ordinal_check CHECK (ordinal >= 0),
  heading text,
  language text NOT NULL CONSTRAINT passage_language_check CHECK (language IN ('portuguese', 'english', 'simple')),
  text text NOT NULL CONSTRAINT passage_text_check CHECK (btrim(text) <> ''),
  scanned boolean NOT NULL DEFAULT false,
  -- Built with the language of the source, so the index serves a search in that language.
  tsv tsvector GENERATED ALWAYS AS (
    CASE language
      WHEN 'portuguese' THEN to_tsvector('${flyway:defaultSchema}.portuguese_unaccent'::regconfig, coalesce(heading, '') || ' ' || text)
      WHEN 'english' THEN to_tsvector('${flyway:defaultSchema}.english_unaccent'::regconfig, coalesce(heading, '') || ' ' || text)
      ELSE to_tsvector('${flyway:defaultSchema}.simple_unaccent'::regconfig, coalesce(heading, '') || ' ' || text)
    END
  ) STORED,
  CONSTRAINT passage_version_fkey FOREIGN KEY (application_id, tenant_id, version_id)
    REFERENCES ${flyway:defaultSchema}.document_version (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT passage_version_path_key UNIQUE (version_id, path),
  CONSTRAINT passage_version_ordinal_key UNIQUE (version_id, ordinal)
);
CREATE INDEX passage_tsv_idx ON ${flyway:defaultSchema}.passage USING gin (tsv);
CREATE INDEX passage_document_idx ON ${flyway:defaultSchema}.passage (document_id);

-- A file or a page that could not be read, for the customer to see. It never closes the version in force.
CREATE TABLE ${flyway:defaultSchema}.source_problem (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), ''),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  source_id uuid NOT NULL,
  address text NOT NULL,
  reason text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  resolved_at timestamp with time zone,
  CONSTRAINT source_problem_source_fkey FOREIGN KEY (application_id, tenant_id, source_id)
    REFERENCES ${flyway:defaultSchema}.source (application_id, tenant_id, id) ON DELETE CASCADE
);

-- What no document answered, as Runtime reports it, so the customer sees what is missing.
CREATE TABLE ${flyway:defaultSchema}.unanswered_question (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT unanswered_question_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT unanswered_question_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  question text NOT NULL CONSTRAINT unanswered_question_question_check CHECK (btrim(question) <> ''),
  source_hint text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

-- Which passages an answer used, with their versions: a turn that Runtime names, and what it quoted.
CREATE TABLE ${flyway:defaultSchema}.answer_use (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT answer_use_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT answer_use_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  turn_ref text NOT NULL CONSTRAINT answer_use_turn_ref_check CHECK (length(turn_ref) BETWEEN 1 AND 200),
  document_id uuid NOT NULL,
  path text NOT NULL,
  version_id uuid NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX answer_use_turn_idx ON ${flyway:defaultSchema}.answer_use (application_id, tenant_id, turn_ref);

-- Every table holds the tenant, and the foreign keys keep a row under the tenant of its source.
DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['source', 'document', 'document_version', 'document_original', 'passage',
    'source_problem', 'unanswered_question', 'answer_use'] LOOP
    EXECUTE format('ALTER TABLE ${flyway:defaultSchema}.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ${flyway:defaultSchema}.%I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON ${flyway:defaultSchema}.%I', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON ${flyway:defaultSchema}.%I
      USING (application_id = nullif(current_setting(''app.application_id'', true), '''')
        AND tenant_id = nullif(current_setting(''app.tenant_id'', true), ''''))
      WITH CHECK (application_id = nullif(current_setting(''app.application_id'', true), '''')
        AND tenant_id = nullif(current_setting(''app.tenant_id'', true), ''''))', name);
    EXECUTE format('DROP POLICY IF EXISTS owner_access ON ${flyway:defaultSchema}.%I', name);
    EXECUTE format('CREATE POLICY owner_access ON ${flyway:defaultSchema}.%I TO knowledge_owner USING (true)', name);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.source, ${flyway:defaultSchema}.document,
  ${flyway:defaultSchema}.document_version, ${flyway:defaultSchema}.document_original, ${flyway:defaultSchema}.passage,
  ${flyway:defaultSchema}.source_problem, ${flyway:defaultSchema}.unanswered_question, ${flyway:defaultSchema}.answer_use
  TO knowledge_runtime;
