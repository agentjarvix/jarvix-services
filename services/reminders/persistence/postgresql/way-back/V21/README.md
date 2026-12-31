# Back from V21

For going back to the version that knows a platform as the application and an agent as the tenant. The script changes the
production database, so each use needs approval on that day.

**The version before does not work with V21 in place,** so this always goes together with the earlier image, and with the
way back of the platform, which sends the earlier headers.

## Steps

1. Stop the service, both `serve` and `sweep`.
2. Run `0-look.sql`. It only reads. If `agent_ids_of_two_customers` is not 0, stop: `1-names.sql` refuses.
3. Run `1-names.sql`.
4. Run `0-look.sql` again. Every count is 0.
5. Start the version before. To go back further, `way-back/V20` comes next, and never before this one.

`1-names.sql` refuses while the service is connected, when a later migration is in the history, or when two customers of
one platform have an agent with the same id. It changes everything or nothing, and changes nothing in a second run.

Each script runs as the owner of the tables, against the database of the deployment:
`PGOPTIONS='-c role=reminders_owner' psql -X -v ON_ERROR_STOP=1 -d <database> < 0-look.sql`

## What is lost

**Which customer each agent is of.** The lists, the reminders, the routines and the notices stay. When V21 runs again,
each row takes its agent's id as its customer's, as in the first time.
