# Back from V20

For going back to the version before, which cannot read a notice that lists many Reminders. The scripts change the
production database, so each use needs approval on that day. Run after the way back of V21, never before it.

## Steps

1. Stop the service, both `serve` and `sweep`.
2. Run `0-function.sql`. It puts V19's function that notifies the alerts back. It refuses while the service is connected
   and when a later migration is in the history.
3. Run `split-notices.sql`. Each Reminder of a notice not yet delivered gets a notice of its own, and V20 leaves
   Flyway's history.
4. Go on to `way-back/V19`, then start the version before.

Each script runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=reminders_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 0-function.sql`

## What is lost

Nothing: no notice is dropped, and a Reminder that waited in a notice with others is told on its own. The notice already
delivered is not touched.
