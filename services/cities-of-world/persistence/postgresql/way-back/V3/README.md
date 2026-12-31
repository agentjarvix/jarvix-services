# Back from V3

For going back to the version before, which starts Mastra on its six tables (`disableInit`, so it does not make them). V3
dropped them. The script makes them again as V2 made them, with their indexes and grants. They were empty where the service
has run, and come back empty. The script changes the production database, so each use needs approval on that day.

## Steps

1. Stop the service, both the service and the loaders.
2. Run `1-mastra.sql`. It refuses while the service is connected and when a later migration is in the history. It changes
   everything or nothing, and a second run changes nothing: the tables are made only when they are missing.
3. Start the version before.

It runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=cities_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 1-mastra.sql`

## What is lost

Nothing: V3 dropped empty tables. V3 leaves Flyway's history, so Flyway makes it again, and drops the tables again, when
the newer version comes back.
