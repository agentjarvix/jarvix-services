# Providers

A catalog of service providers (a plumber, an architect, a welder), built from open data and live search, and searched
by service and place. Each provider has its contacts, the answers of the channels that checked them, and the
recommendations of the community. It has its own data, tests, version and deploy.

## Commands

| Command | What it does |
|---|---|
| `load` | The Overture Maps places load, one run per region, into the catalog. |
| `serve` | The MCP server, behind the check of each call's access. Its tools include `provider_search`, `resolve_contact_reference`, `set_provider_preference`, `record_work_contacts` and `record_channel_verification`. |

A search reads the catalog, and when the configuration says so, live sources: Google Places and a web search (Tavily),
each with a monthly cap you set.

A page of the web search is read the simple way first. When it comes almost empty, because a script draws it, and
`PROVIDERS_BROWSER_URL` says where the `web-browser` service is, that service draws it. With the service down or busy, the
search goes on with what the simple reading brought. Each use is one line in the log, with the site's domain and no address.

### How the month's live searches are shared

Each search that goes to the live sources takes one place of the month, whichever of the two it reads. A search that is
refused a place answers from the catalog alone and says both live sources are spent. The count is by platform and
customer, and the month is the UTC month.

| Setting | Default | What it does |
|---|---|---|
| `PROVIDERS_TAVILY_MONTHLY_CAP` | `1000` | The month's total of places, all customers together. |
| `PROVIDERS_LIVE_SEARCH_PER_CUSTOMER` | `100` | The most one customer may use in the month. |
| `PROVIDERS_LIVE_SEARCH_RESERVE` | `0` | The part of the total kept for the reserved platforms, and no one else. |
| `PROVIDERS_LIVE_SEARCH_RESERVED_FOR_PLATFORMS` | empty | The ids of the platforms the reserve is kept for, separated by commas. |

The customers together may use the total less the reserve. A customer of a reserved platform takes the reserve first,
then what the other customers have not used, and is not held to its own most. The service does not start with a reserve
and no platform to keep it for, or with a reserve at or above the total.

## Run

You need Node.js 26.15 or newer, pnpm, a PostgreSQL database, an Elasticsearch, and a running `cities-of-world` that
`providers` asks for the borders of a city.

```sh
pnpm install                                  # at the root of the repository
docker build -f services/providers/persistence/postgresql/Dockerfile \
  -t providers-migrate services/providers/persistence/postgresql   # the migrations; run it against your database
cd services/providers
pnpm start load                               # fills the catalog from Overture; then: pnpm start serve
```

The variables are the `Providers` block of [`.env.example`](../../.env.example): the databases, Elasticsearch, the access
settings, how to reach `cities-of-world`, and the keys and caps of the live sources, which are optional. To build the
service image, run `docker build -f services/providers/Dockerfile .` at the root of the repository.

## Data

The catalog comes from [Overture Maps](https://overturemaps.org), under the license Overture publishes for its places
theme. Check it before you redistribute what you load.

## Test

`--project providers` runs against a PostgreSQL and an Elasticsearch that Testcontainers starts, so it needs Docker:

```sh
pnpm exec vitest run --config config/typescript/vitest.config.ts --project providers
```
