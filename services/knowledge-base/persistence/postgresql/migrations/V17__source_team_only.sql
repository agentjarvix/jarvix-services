-- #172: a site may be for the team only. A source with team_only answers a call whose asker is the team, and no other:
-- a customer, or a call that does not say who asks, does not find it. The filter is in the search, so what the model is
-- told is only what the asker may read.
-- A note that corrects a passage is a source of its own and carries its own team_only, copied from the source it
-- corrects. Nothing clears it when that source is removed: the correction outlives the site with the site's limits.
-- Nothing that exists changes: no source is for the team only.
-- The image before this one would show a team-only source to a customer, so the way back refuses while there is one.

ALTER TABLE ${flyway:defaultSchema}.source
  ADD COLUMN team_only boolean NOT NULL DEFAULT false;
