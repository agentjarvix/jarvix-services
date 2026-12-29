# Knowledge Base

What a business has already written, such as its site and its PDFs, kept so that an agent finds the passages that
answer a question and answers only from them. It has its own data, tests, version and deploy.

## What it does

- Each source (a site, a file or a short note) is read ahead of time and searched at each question. A new version of a
  document closes the old one and never erases it; only the version in force answers.
- A document is divided by its own structure, and each passage has a key that does not change when the document does:
  the document and the structural path, such as `art-5/par-2`.
- The search is by words, in the language of each source, with accents ignored. The tools hide how it works, so it can
  change later.
- The data of each tenant is kept apart by the database. Which tenant it is comes from the access, never from the model.

## Commands

| Command | What it does |
|---|---|
| `serve` | The MCP server at `/mcp`, behind the check of each call's access. |
| `check` | Reads the sites that are due, one pass after another, until it is stopped. A pass takes a site only when no other has it, so several may run at once. |

A check reads a site from its start page, breadth first, only the pages inside the start page's directory and on its
origin, one request at a time. It keeps a new version of a page only when its text changed. It stops answering with a
page that is no longer linked, or that the site says is gone (404, 410), but only after a check that finished; a check
cut by the page cap or the time limit says so and removes nothing. Only HTML pages are read for now.

Tools, for the model, both read-only: `search`, with a question in words, gives passages with key, address, version and
exact text; `read`, with a key, gives the passage with the headings above it and the passage before and after it.

## Run

You need Node.js 26.15 or newer, pnpm and a PostgreSQL database with the `unaccent` extension installed.

```sh
pnpm install                                  # at the root of the repository
docker build -f services/knowledge-base/persistence/postgresql/Dockerfile \
  -t knowledge-base-migrate services/knowledge-base/persistence/postgresql   # the migrations; run it against your database
cd services/knowledge-base
pnpm start serve
```

The variables are the `Knowledge Base` block of [`.env.example`](../../.env.example). To build the service image, run
`docker build -f services/knowledge-base/Dockerfile .` at the root.

## Test

`pnpm exec vitest run --config config/typescript/vitest.config.ts --project knowledge-base` at the root runs the tests
against a PostgreSQL that Testcontainers starts, so it needs a Docker host. Every document in them is made up.
