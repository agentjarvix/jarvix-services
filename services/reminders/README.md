# Reminders

The lists and the reminders of the people and groups of a platform's agents: due dates, alerts, recurrence,
subtasks and assignees. It says which alerts are due; it does not deliver them: it signs a notice and sends it to the
platform, which writes to the person. It has its own data, tests, version and deploy.

The alerts of one person, or of one group, due in the same minute go in one notice, `reminder.due_together`. One alone goes as
`reminder.due`. A platform must read both before it receives notices from this version.

## Commands

One program, one command per kind of work:

| Command | What it does |
|---|---|
| `serve` | The MCP server at `/mcp`, behind the check of each call's access. |
| `sweep` | Looks for due alerts every `REMINDERS_SWEEP_INTERVAL_SECONDS` and sends a signed notice to each platform's webhook. It never completes a reminder. |

Tools, for the model and the platform: `save_reminder`, `find_reminders`, `complete_reminder`, `delete_reminder`,
`offer_reminder`, `insist_again`, `link_work_reminder`, `complete_work_reminders`, `set_work_reminders_open`,
`fire_talk_alerts`, and `erase_person`, `erase_group`, `erase_agent` and `erase_tenant` for the right to be forgotten.
`erase_tenant` is for the whole customer, so it is the one tool that takes a call with no agent.

Proposals, tasks heard in a group that wait for its yes: `propose_reminder`, `accept_proposals` and `discard_proposals`
for the model. The service sends `reminder.proposed` for each one. When the group's conversation settles, the platform
takes what to ask with `ask_proposals`, or gives up with its own `discard_proposals`. The sweep deletes a proposal 24 hours
after the question with no answer, or after 48 hours when the group was never asked.

Routines, work the platform does by itself at a set time: `save_routine`, `find_routines`, `pause_routine`,
`resume_routine`, `run_routine_now` and `delete_routine` for the model. The sweep sends `routine.due` for each run, and the
platform answers with `record_routine_run`. `ROUTINES_MAX_ACTIVE` (10) limits how many a person, or a group, has active.

## Run

You need Node.js 26.15 or newer, pnpm and a PostgreSQL database.

```sh
pnpm install                                  # at the root of the repository
docker build -f services/reminders/persistence/postgresql/Dockerfile \
  -t reminders-migrate services/reminders/persistence/postgresql   # the migrations; run it against your database
cd services/reminders
pnpm start serve                              # or: pnpm start sweep
```

The variables are the `Reminders` block of [`.env.example`](../../.env.example). `serve` needs the database and the
access settings (`REMINDERS_ACCESS_ISSUER`, `_AUDIENCE`, `_JWKS_URI`, `REMINDERS_TRUSTED_CLIENTS`). `sweep` also needs
`REMINDERS_NOTICE_TARGETS_FILE`: a JSON file from platform id to `{ "url", "secretsFile" }`, where the secrets stay
in the files it names. To build the service image, run `docker build -f services/reminders/Dockerfile .` at the root.

## Test

`pnpm exec vitest run --config config/typescript/vitest.config.ts --project reminders-unit` at the root needs nothing
else. `--project reminders` runs the integration tests against a PostgreSQL that Testcontainers starts, so it needs
Docker.
