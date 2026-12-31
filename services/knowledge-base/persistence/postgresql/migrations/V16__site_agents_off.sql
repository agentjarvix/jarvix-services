-- #172: a site is turned off for one agent, and the others go on with it.
-- except_agent_ids names the agents a source that answers for every agent leaves out: one created later still finds it.
-- It is only for a source with no list, because a list already leaves out whoever is not in it.
-- A site may now have an empty list: it is off for every agent, and comes back with nothing read again. So may a note
-- that corrects a passage, which always answers for the agents of the source it corrects. For anything else V14's rule
-- stands: what nobody can read is removed.
-- Nothing that exists changes: no source has an exception.
-- The image before this one would show the site to the agents that are off, so the way back refuses while there is one.

ALTER TABLE ${flyway:defaultSchema}.source
  ADD COLUMN except_agent_ids text[] NOT NULL DEFAULT '{}'
    CONSTRAINT source_except_agent_ids_check CHECK (array_position(except_agent_ids, NULL) IS NULL),
  ADD CONSTRAINT source_except_agents_of_all_check CHECK (
    agent_ids IS NULL OR cardinality(except_agent_ids) = 0
  ),
  DROP CONSTRAINT source_agent_ids_check,
  ADD CONSTRAINT source_agent_ids_check CHECK (
    agent_ids IS NULL OR (
      array_position(agent_ids, NULL) IS NULL
      AND (cardinality(agent_ids) >= 1 OR kind = 'SITE' OR (kind = 'NOTE' AND replaces_key IS NOT NULL))
    )
  );
