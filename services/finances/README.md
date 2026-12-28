# Finances

The money of the people, groups and tenants of an application: cashbooks, finance accounts and transactions,
installments, bills, receipts, the month's summary, the export and the card bill. Balances are always computed from the
transactions. It has its own data, tests, version and deploy.

## Run

It has one command, `serve`: the MCP server at `/mcp`, behind the check of each call's access. Its tools include
`save_cashbook`, `save_finance_account`, `save_transaction`, `record_installments`, `pay_bill`, `confirm_card_bill`,
`find_transactions`, `get_balances`, `export_cashbook` and the receipt tools (`attach_receipt`, `get_receipt`).

You need Node.js 26.15 or newer, pnpm, a PostgreSQL database and an S3-compatible bucket for the receipt files.

```sh
pnpm install                                  # at the root of the repository
cd services/finances
pnpm start serve
```

The variables are the `Finances` block of [`.env.example`](../../.env.example): the database, the access settings, the
bucket (`FINANCES_RECEIPTS_*`) and the size limit of one export or receipt call. The migrations live in
`persistence/postgresql/migrations`, with a Flyway image in `persistence/postgresql/Dockerfile`. It runs from the sources, as above.

## Test

`--project finances-unit` needs nothing else. `--project finances` runs the integration tests against a PostgreSQL that
Testcontainers starts, so it needs Docker:

```sh
pnpm exec vitest run --config config/typescript/vitest.config.ts --project finances-unit
```
