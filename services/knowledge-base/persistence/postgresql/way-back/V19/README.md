# Back from V19

For going back to the version before a person or a group could keep documents and links of its own. The script changes the
production database, so each use needs approval on that day.

**It deletes what people and groups kept, and nothing brings it back.** The version before knows no owner: left in place,
what one person kept would be the customer's and answer everybody.

The version before may run with V19 still in place only when `sources_to_delete` of `0-look.sql` is 0. When it is not, the
script has to run first: that version shows the address of what somebody kept in the customer's list of problems, and
leaves it behind when it erases the customer.

## Steps

1. Run `0-look.sql`. It only reads: it counts the sources that will be deleted, and how many people and groups lose them.
2. Stop the service, both `serve` and `check`.
3. Run `1-owner.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-owner.sql` refuses while the service is connected or when a later migration is in the history. It changes everything
or nothing, and changes nothing in a second run.

Each script runs as the administrator, against the database of the deployment:
`psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

Every document and link that a person or a group kept, with its text, its versions and the file. The customer's own
sources stay and answer as before.
