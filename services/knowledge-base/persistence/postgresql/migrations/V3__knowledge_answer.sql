-- An answer's use of a passage is told once: a repeat of the same message, passage and version adds nothing.
DELETE FROM ${flyway:defaultSchema}.answer_use first_use
  USING ${flyway:defaultSchema}.answer_use later_use
  WHERE first_use.application_id = later_use.application_id AND first_use.tenant_id = later_use.tenant_id
    AND first_use.turn_ref = later_use.turn_ref AND first_use.document_id = later_use.document_id
    AND first_use.path = later_use.path AND first_use.version_id = later_use.version_id
    AND first_use.ctid > later_use.ctid;
CREATE UNIQUE INDEX answer_use_once_idx ON ${flyway:defaultSchema}.answer_use
  (application_id, tenant_id, turn_ref, document_id, path, version_id);

-- A question without an answer in the documents, told by the message that asked it so that a repeat adds nothing, and
-- of two kinds: nothing was found, or two passages disagreed. The keys are kept as the turn gave them.
ALTER TABLE ${flyway:defaultSchema}.unanswered_question
  ADD COLUMN message_id text CONSTRAINT unanswered_question_message_id_check CHECK (length(message_id) BETWEEN 1 AND 200),
  ADD COLUMN kind text NOT NULL DEFAULT 'NOT_FOUND'
    CONSTRAINT unanswered_question_kind_check CHECK (kind IN ('NOT_FOUND', 'DISAGREEMENT')),
  ADD COLUMN passage_first_key text CONSTRAINT unanswered_question_passage_first_key_check CHECK (length(passage_first_key) BETWEEN 1 AND 600),
  ADD COLUMN passage_first_version integer CONSTRAINT unanswered_question_passage_first_version_check CHECK (passage_first_version >= 1),
  ADD COLUMN passage_second_key text CONSTRAINT unanswered_question_passage_second_key_check CHECK (length(passage_second_key) BETWEEN 1 AND 600),
  ADD COLUMN passage_second_version integer CONSTRAINT unanswered_question_passage_second_version_check CHECK (passage_second_version >= 1),
  ADD CONSTRAINT unanswered_question_passages_check CHECK (
    CASE kind
      WHEN 'DISAGREEMENT' THEN passage_first_key IS NOT NULL AND passage_first_version IS NOT NULL
        AND passage_second_key IS NOT NULL AND passage_second_version IS NOT NULL
      ELSE passage_first_key IS NULL AND passage_first_version IS NULL AND passage_second_key IS NULL AND passage_second_version IS NULL
    END);
CREATE UNIQUE INDEX unanswered_question_message_idx ON ${flyway:defaultSchema}.unanswered_question
  (application_id, tenant_id, message_id) WHERE message_id IS NOT NULL;
