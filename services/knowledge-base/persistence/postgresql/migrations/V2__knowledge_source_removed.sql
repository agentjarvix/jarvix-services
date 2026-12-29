-- A removed source stops answering at once; what it said stays, with its versions, until the customer asks to erase.
ALTER TABLE ${flyway:defaultSchema}.source ADD COLUMN removed_at timestamp with time zone;

-- Who asked a question no document answered, as the application knows them, so erasing a person erases their questions.
-- It is never shown or returned to the customer: the question may come from a team that does not name its asker.
ALTER TABLE ${flyway:defaultSchema}.unanswered_question ADD COLUMN asked_by_id text
  CONSTRAINT unanswered_question_asked_by_id_check CHECK (length(asked_by_id) BETWEEN 1 AND 200);
