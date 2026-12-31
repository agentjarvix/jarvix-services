# Back from V9

For going back to the version before a note could take the place of a passage. The script changes the production
database, so each use needs approval on that day.

**The version before works with V9 in place,** because it names the columns it reads and writes. Going back in the
database is needed only to leave no trace of V9, and never to start that version.

## Steps

1. Stop the service, both `serve` and `check`.
2. Run `0-look.sql`. It only reads.
3. To keep the list of what each note replaced, save the output of this query:
   `SELECT application_id, tenant_id, id, replaces_key, replaces_version FROM services_knowledge.source WHERE replaces_key IS NOT NULL;`
4. Run `1-columns.sql`.
5. Run `0-look.sql` again. Every count is 0.
6. Start the version before.

`1-columns.sql` refuses while the service is connected or when a later migration is in the history. It changes
everything or nothing, and changes nothing in a second run.

Each script runs as the administrator, against the database of the deployment:
`psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

- **Which passage each note replaces.** The notes keep their text and go on answering as any other note, beside the
  passage they corrected, with nothing that says which of the two holds.
- **The page of each passage.** After the newer version comes back, a file shows its pages again only when it is read
  again.
