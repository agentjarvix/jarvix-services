# Back from V17

For going back to the version that counts the live search for the whole service and not for each customer. The script
changes the production database, so each use needs approval on that day.

**The version before works with V17 in place:** it never reads the new table or the two new columns. This way back is
needed only to run V17 again, or to go back further, which refuses while V17 is in the history.

## Steps

1. Stop the service.
2. Run `0-look.sql`. It only reads.
3. Run `1-share.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-share.sql` refuses while the service is connected and when a later migration is in the history. It changes everything
or nothing, and changes nothing in a second run.

Each script runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=providers_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

The customers' counts of the live search for the months so far, and the two numbers of the month's row. The web
source's own count of each month stays, and so does the count of the other live source. After going forward again, a month that was
already running starts each customer's count from 0, so a customer can use its share again in that month.
