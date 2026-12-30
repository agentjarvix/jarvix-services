# Cities of the world

The catalog of the world's countries, states and cities: Overture's Divisions release, the IBGE bridge for Brazil, and
the lookups by name, border and point. It has its own data, tests, version and deploy.

## Commands

| Command | What it does |
|---|---|
| `load --once` | Loads the latest Overture Divisions release into the catalog, once, and ends. A daily job runs it. |
| `serve` | The MCP server, behind the check of each call's access: `find_city` for the model at `/mcp`, and the batch reads for the applications at `/mcp/application` (`classify_points`, `read_boundaries`, `read_neighboring_cities`). |

## Run

You need Node.js 26.15 or newer, pnpm and a PostgreSQL database.

```sh
pnpm install                                  # at the root of the repository
docker build -f services/cities-of-world/persistence/postgresql/Dockerfile \
  -t cities-migrate services/cities-of-world/persistence/postgresql   # the migrations; run it against your database
cd services/cities-of-world
pnpm start load --once                        # loads the latest release and ends; then: pnpm start serve
```

The variables are the `Cities of the world` block of [`.env.example`](../../.env.example): `CITIES_DATABASE_URL` for
`serve`, `CITIES_LOADER_DATABASE_URL` for `load`, and the access settings. To build the service image, run
`docker build -f services/cities-of-world/Dockerfile .` at the root of the repository.

## Data

Divisions come from [Overture Maps](https://overturemaps.org), under the license Overture publishes for that theme, and
the Brazilian municipalities are matched to the public IBGE tables. Check the licenses before you redistribute what you
load.

## Test

`--project cities-of-world` runs against a PostgreSQL that Testcontainers starts, so it needs Docker:

```sh
pnpm exec vitest run --config config/typescript/vitest.config.ts --project cities-of-world
```
