# Knowledge Base

What a business has already written, such as its site and its PDFs, kept so that an agent finds the passages that
answer a question and answers only from them. It has its own data, tests, version and deploy.

## What it does

- Each source (a site, a file or a short note) is read ahead of time and searched at each question. A new version of a
  document closes the old one and never erases it; only the version in force answers.
- A document is divided by its own structure, and each passage has a key that does not change when the document does:
  the document and the structural path, such as `art-5/par-2`.
- A source that was removed can be added again, and answers only once it is read again. A file that was sent can be
  replaced: the old one answers until the new one is read, and goes on answering when the new one cannot be.
- What was read behind a sign-in waits until a person confirms it, unless the owner's guidance said that it may be used
  right away. While it waits, the version confirmed before goes on answering. Each version says who confirmed it and
  when, or the digest of the guidance that allowed it. A person may also refuse it: it never answers, and the person is
  asked again only when the page changes.
- A site that the platform reads itself is added with the platform's own id (`siteId` and `hasSignIn` on `add_source`)
  and is never checked here. Its pages come by `keep_site_page` and leave by `forget_site_page`; `list_waiting_pages` shows the ones that wait, and
  `decide_pages` says what a person decided about them. With the id of a site that is read here, the platform takes it
  over, and what it says, its corrections and its agents stay.
- A page is read the same way by both paths, so the same page gives the same keys: `keep_site_page` takes the page's HTML,
  and only the text that the reading takes out of it is kept. One that says nothing is in `list_source_problems` until it
  is read well.
- A page is kept by an address without what is a session, a secret or tracking. The rest of the query stays, and so does a
  fragment that is a route (`#/alunos/12`), because they may be what tells one page from another.
- The search is by words, in the language of each source, with accents ignored. The tools hide how it works, so it can
  change later.
- The data of each tenant is kept apart by the database. Which tenant it is comes from the access, never from the model.
- A source answers for every agent of its tenant, or only for the agents its owner chose (`agentIds`, kept as a list on the source; no list means every agent, including the ones created later). The model's tools (`/mcp`) filter on the agent the Runtime names in `x-jarvix-agent`, never on one the model says; a source limited to other agents is not found by `search`, `read`, `read_document` or `list_documents`. The owner's tools (`/mcp/platform`) see every source and change the list with `agentIds` on `add_source`, `add_upload` and `add_note`, and with `set_source_agents`. A site can be off for one agent: a list without it, which may be empty, or, for a site of every agent, `exceptAgentIds`. Nothing is erased or read again, and the notes that correct a source always have the same agents as it.

## Commands

| Command | What it does |
|---|---|
| `serve` | The MCP server at `/mcp`, behind the check of each call's access. |
| `check` | Reads the sites and the files that are due, one pass after another, until it is stopped. A pass takes a source only when no other has it. |

A site is read in rounds. A round starts at the start page and follows every link to a page inside the start page's
directory and on its origin, one request at a time, with the part of a link's query that says which page it is
(`?id=12`; a session or a tracking name is dropped, as in a page's address). Where a round has come to is kept in the
database (`site_address`), so a site bigger than one check is read to its end over several: a check is a slice of at most
200 pages or 15 minutes (`KNOWLEDGE_CHECK_MAX_PAGES`, `KNOWLEDGE_CHECK_DEADLINE_SECONDS`), and the next slice follows
`KNOWLEDGE_SITE_RESUME_SECONDS` (300) later; the round's progress shows in `list_sources` as `round`. When no address is
left the round is over: only then does a page that was not seen stop answering, and the next round starts at the normal
interval. A round holds at most `KNOWLEDGE_SITE_ROUND_MAX` addresses (5,000); the rest is not read, and a problem says so.

The pages take turns by kind: a kind is the origin, the path with each all-digit part as `*`, and the names of the query
(`/noticia.php?id=12` and `?id=13` are one kind). An endless kind, like the months of a calendar, is left after
`KNOWLEDGE_SITE_GROUP_IDLE_PAGES` pages in a row (50) that brought no new text, that is, fewer than
`KNOWLEDGE_SITE_NEW_TEXT_CHARACTERS` characters (200) that no other page of the site says, a passage's own heading not
counted; a problem (code `GROUP_LEFT`, the kind as its address) says it stopped, and one with code `ROUND_FULL` says the round was full; `list_sources` gives both as `leftOut` of the site. It keeps a new version of a page only when its text changed, and a
page whose text another page of the round already has is not kept again. Only HTML pages are read for now.

A PDF file is fetched from its address (at most 25 MB), checked by its `%PDF-` first bytes, and converted to Markdown by
a [Docling](https://github.com/docling-project/docling-serve) server in one request, with OCR for the pages that are
images. A law (many `Art. 1º` lines) is divided by article, paragraph, item and subitem, with paths such as
`art-5/par-2/inc-3` that are named by the numbers, so they do not change when an article is added; any other document
is divided by its headings. A passage is marked as scanned when any page it spans was read by OCR, so an answer can say
so. The bytes are kept with the version; a file whose bytes did not change is not converted again. A file over 200
pages (`KNOWLEDGE_FILE_MAX_PAGES`), an Office file that says it has more than 200 MB or 10,000 parts inside, a link that
gives something else than these files, and a file with no text become a problem the customer can read, with a code beside
it for the platform. The page where a passage starts is kept with
it; it comes from the page breaks Docling writes, which is approximate on some layouts.

A file the person sent comes through `add_upload`: a PDF, a photo of a page, or what was said in an audio. The
platform writes the audio down, because this service has no AI key, and its storage gives the text as `text/plain`.
It is divided by sentences, without Docling, and marked as scanned, because a word may have been misheard.

**Production condition:** run one `check` process. It converts one file at a time, with a pause after each, so that
a Docling that other products share is not kept busy, and it sends the whole file in one request, never in slices of
pages, because a slice would cut an article or a table. If another product or a second `check` starts using the same
Docling, or its workers are fewer, slices of pages have to come back, and that is to be decided with production data.

The owner corrects what a passage says with a note that names the passage and the version they read (`replaces`, in
`add_note` and `correct_note`). The document stays as it is. The note comes right before the passage in a search, and
holds only for what it says. Whether the passage still says what the owner read is worked out at each read: `SAME`,
`CHANGED` or `GONE`. When a new version comes into force and only the headings above the text changed, the note goes
with the text: it then names the new passage and the new version.

A Word file (`.docx`) and a spreadsheet (`.xlsx`) are read by the same Docling and known by what is inside them; the
formats of before 2007 are not read. A Word file is divided as a PDF is, with no pages, because where one ends depends
on who opens it. A spreadsheet is converted one sheet at a time, since Docling's Markdown says neither where a sheet
begins nor what it is called: each sheet becomes a heading, a long table repeats its first row in every passage, and a
sheet that whoever made the file hid is never read. One of more than 200 sheets is a problem the customer can read.

`GET /originals/<key>` gives the application the file that a document was read from, byte by byte, for whoever prepares
a document from it. The key is the document's or one of its passages', URL-encoded, and the call carries the same access
and tenant as the others. It answers 404 for what was not read from a file and for what no longer answers.

Tools, for the model, both read-only: `search`, with a question in words, gives passages with key, address, version and
exact text; `read`, with a key, gives the passage with the headings above it and the passage before and after it. When
the person or the group of the conversation asked to keep something that does not answer, `search` also names it in
`notAnswering`, at most ten: `READING` is still being read, and `NOT_READ` could not be read.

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
