# Back from V15

For going back to the version before the platform kept the pages of a site. The script changes the production database,
so each use needs approval on that day.

**Do not run the version before with V15 in place** once a page was refused: it would take that page for one that waits.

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

- **The pages that were refused, who refused them and when.** They never answered. Read again by the newer version, they
  wait again.
- **Whether each site is behind a sign-in.** The platform says it again when it adds the site with the newer version.

The pages of those sites that answer go on answering, and nothing reads them again: a site keeps having no next check.
