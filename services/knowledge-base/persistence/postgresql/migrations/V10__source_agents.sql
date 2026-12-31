-- #211: knowledge per agent. A source answers for the agents of its tenant that its owner chose.
-- NULL says every agent, now and the ones created later: it is a state of its own, not a list of all the ids. A list
-- names only those agents. An empty list is refused, and so is a list with a missing id: a source nobody can read is
-- the same as a removed one, and the owner removes it. The length of each id is checked where the list comes in.
-- Nothing that exists changes: every source keeps answering for every agent.
-- The way back drops the column, and every source then answers for every agent again, so the image before this one
-- must not run while a source is limited to some agents.

ALTER TABLE ${flyway:defaultSchema}.source
  ADD COLUMN agent_ids text[]
    CONSTRAINT source_agent_ids_check CHECK (
      agent_ids IS NULL OR (cardinality(agent_ids) >= 1 AND array_position(agent_ids, NULL) IS NULL)
    );
