# Back from V12

For going back to the version before a page could wait for somebody to confirm it. The script changes the production
database, so each use needs approval on that day.

**The version before works with V12 in place,** and never answers with a page that waits. Two things are different while
it runs: nobody can confirm a page, and erasing a person leaves their id in `confirmed_by`. Erase them again when the
newer version is back.

## Steps

1. Stop the service, both `serve` and `check`.
2. Run `0-look.sql`. It only reads.
3. Run `1-columns.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-columns.sql` refuses while the service is connected or when a later migration is in the history. It changes
everything or nothing, and changes nothing in a second run.

Each script runs as the administrator, against the database of the deployment:
`psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

- **The pages that waited.** They never answered. The site has to be read again for them to come back.
- **Who confirmed each page, when, and the digest of the guidance that allowed it.** The pages go on answering.
