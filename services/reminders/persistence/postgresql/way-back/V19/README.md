# Back from V19

For going back to the version before, which reads the payload of a due notice as exactly the keys it knows. V19 made the
function that notifies the alerts tell who created a Group's alert with no assignee, as `createdById`: every due notice
it makes has that key, null or not, and the version before refuses such a notice. The script puts V17's function back,
takes the key out of the notices not yet delivered, and removes V19 from Flyway's history. The script changes the
production database, so each use needs approval on that day.

Run after the way back of V20, never before it.

## Steps

1. Stop the service, both `serve` and `sweep`.
2. Run `1-function.sql`. It refuses while the service is connected and when a later migration is in the history. It changes
   everything or nothing, and a second run changes nothing.
3. Start the version before.

It runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=reminders_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 1-function.sql`

## What is lost

Who created a Group's alert that has no assignee, in the notices not yet delivered: the version before does not tell it
either. No notice is dropped, and delivered ones are not touched.
