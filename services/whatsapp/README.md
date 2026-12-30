# WhatsApp

The WhatsApp gateway of Jarvix: the published image of
[`digows/whatsapp-gateway`](https://github.com/digows/whatsapp-gateway) at a fixed version, with the settings Jarvix
runs it with. The code lives in digows/whatsapp-gateway; there are no patches here.

## What it does

- Keeps the WhatsApp numbers of one workspace connected, and carries their messages to and from Jarvix over Redis and
  HTTP. What each version does is in the gateway's own documentation.
- Keeps everything in PostgreSQL, in the schema `whatsapp_gateway`, and media in S3-compatible storage. Nothing stays on
  the disk of the container, so more than one instance can run: any of them takes a request, and one holds each number.
  What keeps two of them from holding the same number is a lease in PostgreSQL; `"mode": "cluster"` in the settings is
  only a label.
- The settings are [`gateway.json`](gateway.json), inside the image. It has no secret, no address and no identity: those
  come from the variables below. A missing or empty one stops the start with `CONFIG_ENV_MISSING` and its name.

## Variables

| Variable | What it is | Secret |
|---|---|---|
| `GATEWAY_POSTGRES_URL` | The PostgreSQL database. `serve` uses a restricted role; `migrate` uses the owner of the schema. | Yes |
| `GATEWAY_REDIS_URL` | The Redis server, with AOF on and `noeviction`. | Yes |
| `GATEWAY_HTTP_TOKEN` | The token Jarvix sends on each HTTP request. | Yes |
| `GATEWAY_MEDIA_ACCESS_KEY_ID` | The access key of the media bucket. | Yes |
| `GATEWAY_MEDIA_SECRET_ACCESS_KEY` | The secret of that key. | Yes |
| `GATEWAY_WORKSPACE_ID` | The workspace, a UUID. | No |
| `GATEWAY_MEDIA_ENDPOINT` | The S3 address of the media storage. | No |
| `GATEWAY_MEDIA_BUCKET` | The media bucket. | No |

## Run

```sh
docker build -t jarvix-whatsapp services/whatsapp                 # at the root of the repository
docker run --env-file whatsapp.env jarvix-whatsapp migrate        # before each new version
docker run --env-file whatsapp.env -p 8080:8080 jarvix-whatsapp   # serve
```

It answers `/health/live` and `/health/ready` on port 8080.

## Change the version

Change the version and the digest in the [`Dockerfile`](Dockerfile), in `FROM` and in the labels. The label
`com.agentjarvix.whatsapp-gateway.contracts` is the version of the gateway's contracts that Jarvix must speak.

## Test

`pnpm exec vitest run --config config/typescript/vitest.config.ts --project whatsapp` at the root builds the image and
starts it with a PostgreSQL and a Redis of its own. No number is paired and nothing reaches WhatsApp.
