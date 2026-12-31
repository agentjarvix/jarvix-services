# Back from V14 (and V13)

For going back to the version that knows a platform as the application and an agent as the tenant. The script changes the
production database, so each use needs approval on that day.

**The version before does not work with V14 (and V13) in place,** so this always goes together with the earlier image, and with
the way back of the platform, which sends the earlier headers.

## Steps

1. Stop the service, both `serve` and `check`.
2. Run `0-look.sql`. It only reads. If `sources_limited_to_some_agents` is not 0, stop: `1-names.sql` refuses.
3. Run `1-names.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before.

`1-names.sql` refuses while the service is connected, when a later migration is in the history, or while a source is limited to some agents. It changes
everything or nothing, and changes nothing in a second run.

Each script runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=knowledge_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

**Which agents a source answers for.** The column goes, and every source answers for every agent again, so lift the limit of each limited source before. Nothing else is lost: the tenant of a row stays as it was.
