# Web Browser

Opens a public web page in a real browser and gives it as it looks after its scripts ran, for the services and
capabilities that ask for pages, such as the Knowledge Base. It is one piece for everyone, so that no other service
carries a browser. It keeps nothing: no page, no address, no data of a customer, and it has no database.

## What it does

- One MCP tool at `/mcp`, `open_page`, with a public address, a lane and, optionally, less time than the lane gives.
  The result is one text block of JSON: the final address, the status the site answered, the content type and the HTML
  without `script`, `style` and `noscript`. A page over 5 MB (counted after that) is refused with `TOO_LARGE`, never cut.
- When it cannot give the page it answers an error with a code: `BUSY`, `TOO_LARGE`, `NOT_PUBLIC` (blocked), `TIMEOUT`,
  `NOT_A_PAGE` (a PDF or a download) or `CANNOT_OPEN`.
- Two lanes, each with places of its own: `CONVERSATION` (3 places, 8 s) for a person who waits, and `SITE` (1 place,
  20 s) for a site read ahead of time. A lane with no free place answers `BUSY` at once: there is no queue inside, because
  a line in one pod would wait while another pod is free. More pages at once come from more pods, by hand for now.
- Each page opens in a context of its own: no cookie, no sign-in, nothing from the page before. Downloads are refused,
  dialogs dismissed, popups closed, and images, fonts and media never load.
- Only the clients named in `WEB_BROWSER_TRUSTED_CLIENTS` get in, whatever their signature: no agent's access does. The
  log has one line per page with who asked, the lane, how long and how it ended; never an address or any content.
- Nobody outside the service names the engine (Playwright, with Chromium's headless shell).

## What keeps it safe

It opens any address that a customer types. The service refuses what is not an `http` or `https` address on port 80 or
443, an address with a sign-in, and a host that is a private IP or an internal name, and every request the page makes
goes through the same rule, before anything connects: each hop of a redirect, and what a script, a worker or a frame asks
for. This is only the first line: what holds when a name points inside is a rule of the network on the pods of this service, which refuses the internal ranges, the public address of the server and
IPv6 (see the manifests). It has no secret, no database and no access to Kubernetes, and it writes only to `/tmp` and
`/dev/shm`.

**Chromium's own sandbox** needs user namespaces, which a non-root pod with no capabilities and the default seccomp
profile does not have: with `WEB_BROWSER_SANDBOX` unset Chromium fails to start there ("No usable sandbox"), measured on
the image. The pod runs with `WEB_BROWSER_SANDBOX=off`, and the pod's limits and the network rule are the boundary.

## Run

You need Node.js 26.15 or newer and pnpm. The browser comes with the image, not with `pnpm install`.

```sh
pnpm install                       # at the root of the repository
cd services/web-browser
pnpm start serve                   # needs a browser installed: see the Dockerfile
```

The variables are the `Web Browser` block of [`.env.example`](../../.env.example). To build the image, run
`docker build -f services/web-browser/Dockerfile .` at the root; it installs Chromium at the revision that the pinned
`playwright-core` asks for.

## Test

`pnpm exec vitest run --config config/typescript/vitest.config.ts --project web-browser-unit` at the root runs what needs
no browser. The tests that need Chromium run in the image's `test` stage on a devbox, never on this machine:
`services/web-browser/test/chromium/run-on-devbox.sh [off]` (it builds the stage on fraga and runs it through
`devbox-run.sh`; the argument turns Chromium's sandbox off, which a container needs).
