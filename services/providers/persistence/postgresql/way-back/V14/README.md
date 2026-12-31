# Back from V14

For going back to the version before, which starts Mastra on its seven tables (`disableInit`, so it does not make them). V14
dropped them. The script makes them again as V4 and V12 made them, with their indexes and grants. They were empty where the
service has run, and come back empty. The script changes the production database, so each use needs approval on that day.

Run after the way back of V15, never before it. Then `way-back/V13` comes next.

## Steps

1. Stop the service, both `serve` and the loaders.
2. Run `1-mastra.sql`. It refuses while the service is connected and when a later migration is in the history. It changes
   everything or nothing, and a second run changes nothing: the tables are made only when they are missing.
3. Go on to `way-back/V13`, then start the version before.

It runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=providers_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 1-mastra.sql`

## What is lost

Nothing: V14 dropped empty tables. V14 leaves Flyway's history, so Flyway makes it again, and drops the tables again, when
the newer version comes back.
