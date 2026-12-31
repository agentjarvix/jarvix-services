# Back from V16

For going back to the version that cannot erase a customer. The script changes the production database, so each use
needs approval on that day.

**The version before works with V16 in place:** V16 only added one function, and the earlier image never calls it. This
way back is needed only to run V16 again, or to go back further, which refuses while V16 is in the history.

## Steps

1. Stop the service.
2. Run `0-look.sql`. It only reads.
3. Run `1-functions.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-functions.sql` refuses while the service is connected and when a later migration is in the history. It changes
everything or nothing, and changes nothing in a second run.

Each script runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=providers_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

Nothing: no row is read or changed. A customer erased while V16 was in place stays erased.
