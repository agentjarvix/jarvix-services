# Back from V17

For going back to the version before a source could be for the team only. The script changes the production database, so
each use needs approval on that day.

**Do not run the version before with V17 in place** while a source is for the team only: it would show the source to a
customer.

## Steps

1. Run `0-look.sql`. It only reads. If `sources_for_the_team_only` is not 0, stop: `1-columns.sql` refuses. A source that
   was removed is counted, because the corrections of a site outlive it.
2. Stop the service, both `serve` and `check`.
3. Run `1-columns.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-columns.sql` refuses while the service is connected, when a later migration is in the history, or while a source is for
the team only. It changes everything or nothing, and changes nothing in a second run.

Each script runs as the administrator, against the database of the deployment:
`psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

Nothing that answers: it goes back only when no source is for the team only. Turning every one off first is a decision
for the person who owns the site, and the script makes none.
