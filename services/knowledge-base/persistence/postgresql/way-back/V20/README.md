# Back from V20

For going back to a version that adds a source by `source_address_idx`, the one before V19. The version of V19 runs with
V20 in place, and needs none of this. The script changes the production database, so each use needs approval on that day.

**It deletes what people and groups keep at an address that another source of the same customer has too,** because the
index takes one source for each address. Nothing brings it back. What the customer gave stays.

## Steps

1. Run `0-look.sql`. It only reads, and counts the sources that will be deleted.
2. Stop the service, both `serve` and `check`.
3. Run `1-index.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

Until V20 is back, nobody can keep an address that another source has. Turn the keeping of documents off meanwhile.

`1-index.sql` refuses while the service is connected or when a later migration is in the history. It changes everything
or nothing, and changes nothing in a second run.

Each script runs as the administrator, against the database of the deployment:
`psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`
