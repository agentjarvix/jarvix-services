# Back from V13

For going back to the version before. V13 made `overture_scan_progress`, which the version before does not read. The script
only takes V13 out of Flyway's history, so that Flyway makes it again when the newer version comes back. The table stays,
with where each load of a city had stopped, and V13 makes it with `IF NOT EXISTS`. The script changes the production
database, so each use needs approval on that day.

Run after the way back of V14, never before it.

## Steps

1. Stop the service, both `serve` and the loaders.
2. Run `1-forget.sql`. It refuses while the service is connected and when a later migration is in the history.
3. Start the version before.

It runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=providers_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 1-forget.sql`

## What is lost

Nothing: the table and its rows stay.
