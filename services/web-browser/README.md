# Web Browser

Opens a public web page in a real browser and gives it as it looks after its scripts ran, for the services and
capabilities that ask for pages, such as the Knowledge Base. It is one piece for everyone, so that no other service
carries a browser. It keeps nothing of a page: no text, no address, no password. Its only data is the line of who waits
for a place, with ids, times and kinds.

## What it does

- An MCP tool at `/mcp`, `open_page`, with a public address, a lane and, optionally, less time than the lane gives.
  The result is one text block of JSON: the final address, the status the site answered, the content type and the HTML
  without `script`, `style` and `noscript`. A page over 5 MB (counted after that) is refused with `TOO_LARGE`, never cut.
  With `format: "TEXT"` it gives only the words of the page, in `text`, instead of the HTML.
- When it cannot give the page it answers an error with a code: `BUSY`, `TOO_LARGE`, `NOT_PUBLIC` (blocked), `TIMEOUT`,
  `NOT_A_PAGE` (a PDF or a download) or `CANNOT_OPEN`.
- A second MCP tool, `read`, with only a public address, gives the words of a page without a browser: fast, with no place
  in the line, and its scripts do not run. It takes up to 20 s, 1 MB and 3 redirects, checks the address of each hop
  before it connects, and answers an error with a code: `BLOCKED`, `TOO_LARGE`, `TIMEOUT`, `REDIRECT_LIMIT`,
  `UNSUPPORTED`, `HTTP_ERROR` or `NETWORK_ERROR`.
- Two lanes, each with places of its own: `CONVERSATION` (3 places, 8 s) for a person who waits, and `SITE` (1 place,
  20 s) for a site read ahead of time. With no free place the page waits in the line, and answers `BUSY` when its time
  passes. With `waitSeconds` it waits less; with 0 it answers `BUSY` at once unless a place is free now. More pages at
  once come from more pods.
- It says who it is: the name of the Chrome that is running, and then `JarvixAgent/1.0` with the page that explains it. A
  site that refuses it is respected.
- Each page opens in a context of its own: no cookie, no sign-in, nothing from the page before. Downloads are refused,
  dialogs dismissed, popups closed, and images, fonts and media never load.
- Only the clients named in `WEB_BROWSER_TRUSTED_CLIENTS` get in, whatever their signature: no agent's access does. The
  log has one line per page with who asked, the lane, how long and how it ended; never an address or any content.
- Nobody outside the service names the engine (Playwright, with Chromium's headless shell).

## The line

One line for all the pods, in the schema `services_web_browser` (`persistence/postgresql`), decides who gets each place.

- **Turns:** the tenant that was served longest ago goes first. A tenant, or a person of it, at its most waits while
  others go in. Each kind of place (`CONVERSATION`, `SITE`, `SESSION`) is counted apart. A tenant is a customer
  of a platform, and all its agents share its places. The mosts are the service's settings, `WEB_BROWSER_TENANT_MOST` and
  `WEB_BROWSER_PERSON_MOST`, and no call says others.
- **Where:** a page is opened by the pod that was asked for it. A session goes to any pod with a free place.
- **A pod that dies** is noticed after 30 s without a sign of life: what it held ends at that last sign, and its places
  are free.
- **The time of the machine** is counted by the database's clock, from when a place is given until it is free.
  `GET /usage?from=&to=` lists it for each request that ended, of the
  platform in `x-jarvix-platform`, with its tenant and its agent: null when it was for the whole tenant.
- When the database cannot be reached nobody gets a place, and whoever asked is told `BUSY`.

## Sessions

Plain JSON over HTTP, for a client that is trusted, with `x-jarvix-platform` and `x-jarvix-tenant`,
`x-jarvix-agent` unless it is for the whole tenant, and `x-jarvix-person` when it is for a person. They are on only when `POD_IP` is set.

| Call | What it does |
| --- | --- |
| `POST /sessions` | Waits for a place: `{sessionId, pod}`. Every other call goes to that `pod`. |
| `POST /sessions/:id/sign-in` | The site, and its sign-in when it has one, only now that there is a place: `{page}`. Once per session. |
| `POST /sessions/:id/actions` | One action: `read`, `open`, `follow`, `back`, `search`, `type`, `choose`, `form` or `submit`. |
| `DELETE /sessions/:id` | Ends it: 204, or 404 when this pod does not have it. |

- **Only `submit` sends.** Once a page has loaded, every request of it that is not a GET or a HEAD is cut, and the action
  answers `BLOCKED_SEND`. While it loads, its own scripts may use any method, because many systems load their data so. A
  badly built system may still change something through a plain link: whoever uses this never follows a link that acts.
- **What is approved is what is sent.** In `form`, the answer says what the form of a button is, without any value: origin,
  path, target, button and boxes. `submit` carries it back, and when the page has another one just before the click it answers
  `NOT_SENT` with `MISMATCH`.
- `form` also gives what the person approves. With `fields` it fills the boxes first, and still sends nothing. All its
  numbers are those of the `page` in the same answer:
  - `buttonRef`, and `boxes` in the order of the page: `{ref, name, label, kind, editable, value?}`. `kind` is `TEXT`,
    `CHOICE`, given by the words of its option, `CHECK`, `RADIO`, `PASSWORD` or `OTHER`; the last two have no value, and neither has a box that holds a
    secret of the sign-in.
  - `targetAddress`, whole; `regionDigest`, the SHA-256 of the visible words around the form, up to the next form; and
    `hiddenNames`, the names of the boxes that nobody sees.
- When filling the boxes makes the page move on, because it sends itself on a change, `form` answers `NAVIGATED` and
  `submit` answers `MAY_HAVE_BEEN_SENT`. When what it tried was a POST, it was cut, nothing went out, and both answer
  `BLOCKED_SEND`.
- **A session stays in its site:** the domain of its address, by the public list of domain endings, and of where that
  address led.
- `read` also gives `content`, the page to keep: its address, its text without the numbers and the values of boxes, and its
  `html` as it was drawn, with no script, style, box, comment or attribute: only the elements, their text, the structured
  data of a business and which parts are hidden. Past `WEB_BROWSER_MAX_BYTES` it is refused as `TOO_LARGE`.
- `open` and `follow` also give `status`, the HTTP status that the site answered for that very address. It is left out
  when the site sent the page to another address, when no document was loaded, and when the page moved on by itself.
- A session opens at most `WEB_BROWSER_SESSION_PAGES` pages, 50 to begin with, and then answers `PAGE_LIMIT`.

## What keeps it safe

It opens any address that a customer types. The service refuses what is not an `http` or `https` address on port 80 or
443, an address with a sign-in, and a host that is a private IP or an internal name, and every request the page makes
goes through the same rule, before anything connects: each hop of a redirect, and what a script, a worker or a frame asks
for. This is only the first line: what holds when a name points inside is a rule of the network on the pods of this service, which refuses the internal ranges, the public address of the server and
IPv6 (see the manifests). Its only secret opens the line, with a login that sees nothing else. It has no access to
Kubernetes, and it writes only to `/tmp` and `/dev/shm`.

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
no browser and no database. `--project web-browser` runs the line against PostgreSQL, through `devbox-run.sh`. The tests that need Chromium run in the image's `test` stage on a devbox, never on this machine:
`services/web-browser/test/chromium/run-on-devbox.sh [off]` (it builds the stage on fraga and runs it through
`devbox-run.sh`; the argument turns Chromium's sandbox off, which a container needs).
