# Back from V18

For going back to the erasure of a customer that leaves its counts of the live search. The script changes the production
database, so each use needs approval on that day.

**The version before works with V18 in place:** it calls the same function. This way back is needed only to run V18
again, or to go back further, which refuses while V18 is in the history.

## Steps

1. Run `0-look.sql`. It only reads.
2. Run `1-function.sql`. The service may go on: a call finds either one function or the other.
3. Run `0-look.sql` again. Every count is 0.

`1-function.sql` refuses when a later migration is in the history. It changes everything or nothing, and changes nothing
in a second run.

Each script runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=providers_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

Nothing: no row is read or changed. The counts of a customer erased while V18 was in place stay erased. Until V18 comes
back, erasing a customer leaves its counts.
