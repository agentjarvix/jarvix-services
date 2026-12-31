# Back from V16

For going back to the version before a site could be off for one agent. The script changes the production database, so
each use needs approval on that day.

**Do not run the version before with V16 in place** while a source is off for some agent: it would show the source to
that agent.

## Steps

1. Run `0-look.sql`. It only reads. If `sources_off_for_some_agent` is not 0, stop: `1-columns.sql` refuses. A source that
   was removed is not counted.
2. Stop the service, both `serve` and `check`.
3. Run `1-columns.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-columns.sql` refuses while the service is connected, when a later migration is in the history, or while a source is off
for some agent. It changes everything or nothing, and changes nothing in a second run.

Each script runs as the administrator, against the database of the deployment:
`psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

Nothing that answers: it goes back only when no source in use is off for an agent. A source that was removed loses which
agents it was off for, and is given its agents again when it comes back.
