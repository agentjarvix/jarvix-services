<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/agentjarvix/jarvix-services/main/assets/jarvix-logo-dark.svg">
    <img src="https://raw.githubusercontent.com/agentjarvix/jarvix-services/main/assets/jarvix-logo-light.svg" alt="jarvix" height="56">
  </picture>
</p>

<h1 align="center">Jarvix Services</h1>

<p align="center">
  <strong>What an AI agent remembers, finds and counts</strong><br>
  Reminders, service providers, the cities of the world and finances, as MCP services for Jarvix on WhatsApp, Telegram, Teams, Slack and Discord.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-111110" alt="License: Apache-2.0"></a>
  <a href="https://agentjarvix.com/en/docs/services-overview/"><img src="https://img.shields.io/badge/docs-agentjarvix.com-111110" alt="Docs"></a>
  <a href="https://github.com/agentjarvix/community"><img src="https://img.shields.io/badge/community-GitHub-111110" alt="Community"></a>
</p>

<p align="center">
  <a href="https://agentjarvix.com/en/docs/services-overview/">How services work</a> ·
  <a href="https://agentjarvix.com/en/docs/mcp/">MCP</a> ·
  <a href="https://agentjarvix.com/en/services/">Jarvix Services</a> ·
  <a href="https://github.com/agentjarvix/community">Community</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/agentjarvix/jarvix-services/main/assets/diagram-dark.png">
  <img src="https://raw.githubusercontent.com/agentjarvix/jarvix-services/main/assets/diagram-light.png" alt="Four services, one MCP server each, each keeping its own data apart for every tenant: Reminders keeps lists and reminders of people and groups, with due dates, alerts, recurrence, subtasks and assignees (PostgreSQL); Providers finds service providers by service and place, with each one's contact and the community's recommendations (PostgreSQL and Elasticsearch); Cities of the world looks up countries, states and cities by name, border and point (PostgreSQL); Finances keeps cashbooks, accounts, transactions, installments, bills, receipts and the month's summary (PostgreSQL and S3)." width="100%">
</picture>

---

Jarvix Runtime gives an application an agent that talks with people. When the agent needs something that must be
remembered, found or counted, it asks a service. These four are the ones Jarvix ships, and anyone can run them with their
own configuration, next to a Runtime or on their own.

| Service | What it keeps | Storage |
|---|---|---|
| [`reminders`](services/reminders) | Lists and reminders of people and groups: due dates, alerts, recurrence, subtasks and assignees. It says which alerts are due; it does not deliver them. | PostgreSQL |
| [`providers`](services/providers) | A catalog of service providers (a plumber, an architect, a welder) built from open data and live search, searched by service and place, with each one's contact and the recommendations of the community. | PostgreSQL and Elasticsearch |
| [`cities-of-world`](services/cities-of-world) | The world's countries, states and cities, with lookups by name, border and point. | PostgreSQL |
| [`finances`](services/finances) | Cashbooks, accounts, transactions, installments, bills, receipts and the month's summary. Balances are always computed from the transactions. | PostgreSQL and S3-compatible storage |

[`whatsapp`](services/whatsapp) is not a service of that kind: it is the published
[WhatsApp gateway](https://github.com/digows/whatsapp-gateway) with the settings Jarvix runs it with.

Every service is one program with commands (`serve` answers over MCP, and some have a `load` or a `sweep` for background
work), checks the access of each call against the issuer you configure, and keeps one tenant's data apart from another's.

## Run a service

You need Node.js 26.15 or newer, [pnpm](https://pnpm.io) and the database of the service.

```sh
pnpm install
cp .env.example .env     # fill in the variables of the service you run
cd services/reminders
pnpm start serve
```

`.env.example` lists every variable, grouped by service. Each service also builds as a container image from the
`Dockerfile` in its folder, with the repository root as the build context.

## Develop

```sh
pnpm check               # format, typecheck, lint and tests
```

The integration tests start their own PostgreSQL and Elasticsearch with [Testcontainers](https://testcontainers.com), so
they need a running Docker. The unit projects (`reminders-unit`, `finances-unit`) need nothing.

## Data and terms

- **Overture Maps.** `providers` and `cities-of-world` load Overture Maps data, under the license Overture publishes for
  each theme. Check it before you redistribute what you load.
- **IBGE.** `cities-of-world` uses the public IBGE municipality tables for Brazil.

## Get help and contribute

Questions, bugs and ideas all go to [`agentjarvix/community`](https://github.com/agentjarvix/community). Pull requests
are welcome here, and by sending one you license it under Apache-2.0. Report a vulnerability privately, in the Security
tab of this repository.

## Jarvix

[agentjarvix.com](https://agentjarvix.com) · [Docs](https://agentjarvix.com/en/docs/) ·
[Community](https://github.com/agentjarvix/community) ·
[`jarvix-sdk`](https://github.com/agentjarvix/jarvix-sdk) ·
[`jarvix-capabilities`](https://github.com/agentjarvix/jarvix-capabilities)

The specifications in [`docs/`](docs) are the source of truth for each service. A document cited by name without a link
belongs to Jarvix Runtime or Jarvix Assistant, whose code is closed.

## License

[Apache-2.0](LICENSE).
