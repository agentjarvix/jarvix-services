# Back from V18

For going back to the version before a site was read over several checks. The script changes the production database, so
each use needs approval on that day.

## Steps

1. Run `0-look.sql`. It only reads: it counts the sites in the middle of a round and the addresses they hold.
2. Stop the service, both `serve` and `check`.
3. Run `1-table.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-table.sql` refuses while the service is connected or when a later migration is in the history. It changes everything or
nothing, and changes nothing in a second run.

Each script runs as the administrator, against the database of the deployment:
`psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

Only the place each unfinished round had reached: the version before reads a site from its first page at every check, as
it did. What was read stays and answers as before.
