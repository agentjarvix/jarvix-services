import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { checkDueSources, checkSettings } from "../../../src/application/sources/check-pass.ts";
import { knowledgeMcpHttpServer } from "../../../src/infrastructure/mcp/knowledge-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlKnowledge } from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import { BrowserNotAvailableError } from "../../../src/infrastructure/web/browser-page-fetch.ts";
import { FetchRefusedError, type PublicFetchResult } from "../../../src/infrastructure/web/public-fetcher.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** What a person or a group asked to keep, on the real store and by the real headers. Every text is made up. */
const platformId = `app-${randomUUID()}`;
const runtimeId = `runtime-${randomUUID()}`;
const agent = "agent-one";

/** Who the conversation is with, as the Runtime says it. */
interface Conversation
{
  readonly person?: string;
  /** The groups of the person; left out, they are not said, as an earlier Runtime does. */
  readonly groups?: readonly string[];
  readonly group?: string;
  readonly agent?: string;
  /** The app's own access instead of the Runtime's. */
  readonly byApp?: true;
}

interface Answer
{
  readonly status: string;
  readonly sourceId?: string | undefined;
}

interface CountRow
{
  readonly count: number;
}

const KeepSchema = z.looseObject({ status: z.string(), sourceId: z.string().optional() });
const KeptSchema = z.looseObject({
  kept: z.array(z.looseObject({
    sourceId: z.string(),
    address: z.string(),
    title: z.string().nullable(),
    state: z.string(),
    problem: z.string().nullable(),
  })),
});
const DoneSchema = z.looseObject({ done: z.boolean() });
const ErasedSchema = z.looseObject({ erased: z.int() });
const RecordedSchema = z.looseObject({ recorded: z.int() });
const SourcesSchema = z.looseObject({ sources: z.array(z.looseObject({ id: z.string() })) });
const ProblemsSchema = z.looseObject({ problems: z.array(z.looseObject({ sourceId: z.string() })) });
const QuestionsSchema = z.looseObject({ questions: z.array(z.looseObject({ question: z.string() })) });
const SearchSchema = z.looseObject({
  passages: z.array(z.looseObject({ key: z.string(), version: z.int(), text: z.string() })),
});
const AnythingSchema = z.looseObject({});
const FoundSchema = z.looseObject({ found: z.boolean() });

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let store: PostgreSqlKnowledge;
let administrator: pg.Pool;
let url: URL;
let close: () => Promise<void>;

/** The web of the test: what each address answers, and what was asked for. */
const pages = new Map<string, string | Error>();
const drawn = new Map<string, string | Error>();
const uploads = new Map<string, string>();
const fetched: string[] = [];
/** How far the passes are ahead of the database's clock: what a test just kept is always due, however slow it runs. */
let aheadMs = 0;

const verify: AccessVerifier = (access) =>
{
  if (access === "access-of-app") return Promise.resolve(platformId);
  if (access === "access-of-runtime") return Promise.resolve(runtimeId);
  return Promise.reject(new AccessRefused("signature"));
};

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  database = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("knowledge") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  store = new PostgreSqlKnowledge(database);
  administrator = new pg.Pool({ connectionString: environment.connectionUrl("administrator") });
  const server = knowledgeMcpHttpServer({
    verify,
    trustedClients: new Set([runtimeId]),
    log: () => undefined,
    knowledge: store,
    uploadHost: "files.example.test",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}`);
  close = () => new Promise((resolve) => server.close(() => resolve()));
}, 300000);

afterAll(async () =>
{
  await close();
  await database.destroy();
  await administrator.end();
  await environment.stop();
}, 300000);

beforeEach(async () =>
{
  pages.clear();
  drawn.clear();
  uploads.clear();
  fetched.length = 0;
  aheadMs = 60_000;
  // A pass reads whatever is due: one test's must not meet another's.
  await administrator.query("DELETE FROM source");
});

function headersOf(tenant: string, talk: Conversation): Record<string, string>
{
  return {
    authorization: `Bearer ${talk.byApp === true ? "access-of-app" : "access-of-runtime"}`,
    "x-jarvix-platform": platformId,
    "x-jarvix-tenant": tenant,
    "x-jarvix-agent": talk.agent ?? agent,
    ...(talk.person === undefined ? {} : { "x-jarvix-runtime-person": talk.person }),
    ...(talk.groups === undefined ? {} : { "x-jarvix-runtime-person-groups": talk.groups.join(",") }),
    ...(talk.group === undefined ? {} : { "x-jarvix-runtime-group": talk.group }),
  };
}

async function call<Schema extends z.ZodType>(
  path: "/mcp" | "/mcp/platform",
  tenant: string,
  talk: Conversation,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, url), {
      requestInit: { headers: headersOf(tenant, talk) },
    }),
  );
  try
  {
    const result = await client.callTool({ name, arguments: input });
    if (result.isError === true) throw new Error(JSON.stringify(result.content));
    return schema.parse(result.structuredContent);
  }
  finally
  {
    await client.close();
  }
}

function keepDocument(
  tenant: string,
  talk: Conversation,
  name: string,
  text: string,
  most = 50,
): Promise<Answer>
{
  const link = `https://files.example.test/${randomUUID()}`;
  uploads.set(link, text);
  return call("/mcp/platform", tenant, talk, "keep_document", {
    url: link,
    name,
    contentType: "application/pdf",
    language: "portuguese",
    most,
  }, KeepSchema);
}

function keepLink(tenant: string, talk: Conversation, address: string, most = 50): Promise<Answer>
{
  return call(
    "/mcp/platform",
    tenant,
    talk,
    "keep_link",
    { address, language: "portuguese", most },
    KeepSchema,
  );
}

async function keptOf(tenant: string, talk: Conversation)
{
  return (await call("/mcp/platform", tenant, talk, "list_kept", {}, KeptSchema)).kept;
}

async function found(tenant: string, talk: Conversation, question: string)
{
  return (await call("/mcp", tenant, talk, "search", { question }, SearchSchema)).passages;
}

/** One pass over what is due, with the made-up web. */
async function pass(browser = false): Promise<unknown[]>
{
  const failures: unknown[] = [];
  const answer = (world: Map<string, string | Error>, address: string): Promise<PublicFetchResult> =>
  {
    const page = world.get(address);
    if (page === undefined)
    {
      return Promise.reject(new FetchRefusedError("HTTP_STATUS", "The site answered 404", 404));
    }
    if (page instanceof Error) return Promise.reject(page);
    return Promise.resolve({
      status: "OK",
      finalUrl: address,
      contentType: "text/html; charset=utf-8",
      body: Buffer.from(page),
      etag: null,
      lastModified: null,
    });
  };
  await checkDueSources(
    store,
    checkSettings(),
    {
      fetchPage: (address) =>
      {
        fetched.push(address);
        return answer(pages, address);
      },
      renderPage: browser ? (_scope, address) => answer(drawn, address) : null,
      pause: () => Promise.resolve(),
      now: () => Date.now() + aheadMs,
      stopped: () => false,
    },
    {
      fetchFile: () => Promise.reject(new FetchRefusedError("HTTP_STATUS", "The site answered 404", 404)),
      fetchUpload: (link) =>
        Promise.resolve({
          status: "OK",
          finalUrl: link,
          contentType: "application/pdf",
          body: Buffer.from(`%PDF-1.7\n${uploads.get(link) ?? ""}`),
          etag: null,
          lastModified: null,
        }),
      convert: (file) =>
        Promise.resolve({
          markdown: Buffer.from(file).toString("utf8").replace("%PDF-1.7\n", ""),
          pageCount: 1,
          scannedPages: [],
        }),
      signal: new AbortController().signal,
      lock: { tryAcquire: () => Promise.resolve({ release: () => Promise.resolve() }) },
    },
    (_scope, _sourceId, error) => failures.push(error),
  );
  return failures;
}

/** How many rows of the tenant each table holds, by the superuser, whom no row security binds. */
async function rowsOf(tenant: string): Promise<Record<string, number>>
{
  const counts: Record<string, number> = {};
  for (
    const table of [
      "source",
      "document",
      "document_version",
      "document_original",
      "passage",
      "source_problem",
    ]
  )
  {
    const { rows } = await administrator.query<CountRow>(
      `SELECT count(*)::int AS count FROM ${table} WHERE tenant_id = $1`,
      [tenant],
    );
    counts[table] = rows[0]?.count ?? -1;
  }
  return counts;
}

async function ownedBy(owner: string): Promise<number>
{
  const { rows } = await administrator.query<CountRow>(
    "SELECT count(*)::int AS count FROM source WHERE owner_id = $1",
    [owner],
  );
  return rows[0]?.count ?? -1;
}

const nothingLeft = {
  source: 0,
  document: 0,
  document_version: 0,
  document_original: 0,
  passage: 0,
  source_problem: 0,
};

function newTenant(): string
{
  return `tenant-${randomUUID()}`;
}

async function customerNote(tenant: string, text: string): Promise<string>
{
  return store.addNote({ platformId, tenantId: tenant }, { text, language: "portuguese" });
}

it("answers whoever kept a document and nobody else, in a private conversation, in a group and by the Console", async () =>
{
  const tenant = newTenant();
  const p = randomUUID();
  const q = randomUUID();
  const group = randomUUID();
  await customerNote(tenant, "O seguro da loja cobre incêndio.");
  const kept = await keepDocument(
    tenant,
    { person: p, groups: [] },
    "apolice.pdf",
    "O seguro do carro cobre vidro.",
  );
  expect(kept.status).toBe("KEPT");
  expect(await keptOf(tenant, { person: p, groups: [] })).toMatchObject([
    { address: "apolice.pdf", state: "READING", problem: null },
  ]);
  expect(await pass()).toEqual([]);
  expect(await keptOf(tenant, { person: p, groups: [] })).toMatchObject([{ state: "ANSWERS" }]);
  const question = "seguro cobre";
  const mine = await found(tenant, { person: p, groups: [group] }, question);
  expect(mine.map(({ text }) => text).join("\n")).toContain("vidro");
  expect(mine).toHaveLength(2);
  const others: readonly Conversation[] = [
    { person: q, groups: [group] },
    // P talks in the group: what is P's stays out of it.
    { person: p, groups: [], group },
    {},
    // An earlier Runtime, which does not say that the conversation is a group's.
    { person: p },
    // The app's own access names P: it is not trusted to.
    { person: p, groups: [], byApp: true },
  ];
  for (const talk of others)
  {
    const texts = (await found(tenant, talk, question)).map(({ text }) => text);
    expect(texts, JSON.stringify(talk)).toHaveLength(1);
    expect(texts[0], JSON.stringify(talk)).toContain("incêndio");
  }
  // Nor by a key that somebody was told, of the passage or of the file.
  const key = mine.find(({ text }) => text.includes("vidro"))?.key ?? "";
  for (const talk of others)
  {
    expect((await call("/mcp", tenant, talk, "read", { key }, FoundSchema)).found).toBe(false);
    const original = await fetch(new URL(`/originals/${encodeURIComponent(key)}`, url), {
      headers: headersOf(tenant, talk),
    });
    expect(original.status).toBe(404);
  }
  // What is P's says so, and what is the customer's says nothing.
  expect(mine.map((passage) => [passage.text.includes("vidro"), passage["kept"]]).sort())
    .toEqual([[false, undefined], [true, true]]);
  const alone = { person: p, groups: [] };
  expect(await call("/mcp", tenant, alone, "read", { key }, AnythingSchema)).toMatchObject({
    passage: { kept: true },
  });
  expect(await call("/mcp", tenant, alone, "read_document", { document: key }, AnythingSchema)).toMatchObject(
    {
      kept: true,
    },
  );
  const original = await fetch(new URL(`/originals/${encodeURIComponent(key)}`, url), {
    headers: headersOf(tenant, { person: p, groups: [] }),
  });
  expect(original.status).toBe(200);
  await original.arrayBuffer();
  // The tools of the Console list the customer's alone, even in a call that names P.
  for (const talk of [{}, { person: p, groups: [] }])
  {
    const { sources } = await call("/mcp/platform", tenant, talk, "list_sources", {}, SourcesSchema);
    expect(sources.map(({ id }) => id)).not.toContain(kept.sourceId);
    expect(sources).toHaveLength(1);
  }
});

it("answers with what a group keeps in the group and in the private conversations of its people", async () =>
{
  const tenant = newTenant();
  const p = randomUUID();
  const group = randomUUID();
  await keepDocument(
    tenant,
    { person: p, groups: [], group },
    "escala.pdf",
    "A escala do time muda na sexta.",
  );
  await pass();
  const question = "escala do time";
  expect(await found(tenant, { person: p, groups: [], group }, question)).toHaveLength(1);
  expect(await found(tenant, { person: randomUUID(), groups: [randomUUID(), group] }, question)).toHaveLength(
    1,
  );
  expect(await found(tenant, { person: randomUUID(), groups: [] }, question)).toHaveLength(0);
  expect(await found(tenant, { group: randomUUID() }, question)).toHaveLength(0);
  // It is the group's: P alone does not list it nor forget it.
  const [thing] = await keptOf(tenant, { group });
  expect(await keptOf(tenant, { person: p, groups: [group] })).toEqual([]);
  expect(
    await call("/mcp/platform", tenant, { person: p, groups: [group] }, "forget_kept", {
      sourceId: thing?.sourceId,
    }, DoneSchema),
  ).toEqual({ done: false });
  expect(await ownedBy(group)).toBe(1);
});

it("keeps a person's documents to the agent they were kept with", async () =>
{
  const tenant = newTenant();
  const talk = { person: randomUUID(), groups: [] };
  await keepDocument(tenant, talk, "receita.pdf", "A receita leva canela.");
  await pass();
  expect(await found(tenant, talk, "receita canela")).toHaveLength(1);
  expect(await found(tenant, { ...talk, agent: "agent-two" }, "receita canela")).toHaveLength(0);
});

it("reads one page of a link, once, and gives each person a source of their own for the same one", async () =>
{
  const tenant = newTenant();
  const address = "https://exemplo.test/blog/receita";
  pages.set(
    address,
    `<title>Bolo</title><main><h1>Bolo</h1><p>O bolo assa por quarenta minutos.</p><a href="/blog/receita/outra">mais</a></main>
     <footer>Rua das Flores, 10</footer>`,
  );
  const p = { person: randomUUID(), groups: [] };
  const q = { person: randomUUID(), groups: [] };
  const first = await keepLink(tenant, p, address);
  expect(await keepLink(tenant, p, address)).toEqual({ status: "THERE", sourceId: first.sourceId });
  const other = await keepLink(tenant, q, address);
  expect(other.status).toBe("KEPT");
  expect(other.sourceId).not.toBe(first.sourceId);
  expect(await pass()).toEqual([]);
  expect(fetched).toEqual([address, address]);
  expect(await keptOf(tenant, p)).toMatchObject([{ address, title: "Bolo", state: "ANSWERS" }]);
  expect((await found(tenant, q, "quanto tempo assa o bolo")).length).toBeGreaterThan(0);
  aheadMs += 90 * 86_400_000;
  await pass();
  expect(fetched).toHaveLength(2);
  // The customer's own source at the same address is another one still.
  const scope = { platformId, tenantId: tenant };
  const theirs = await store.addSource(scope, { kind: "SITE", address, language: "portuguese" });
  expect([first.sourceId, other.sourceId]).not.toContain(theirs);
});

it("draws a page that comes almost empty, and waits for a browser that is away", async () =>
{
  const tenant = newTenant();
  const talk = { person: randomUUID(), groups: [] };
  const address = "https://exemplo.test/app";
  pages.set(address, "<title>App</title><main></main>");
  drawn.set(address, new BrowserNotAvailableError("The Web Browser had no place"));
  await keepLink(tenant, talk, address);
  expect(await pass(true)).toEqual([]);
  expect(await keptOf(tenant, talk)).toMatchObject([{ state: "READING" }]);
  drawn.set(address, "<title>App</title><main><p>O show começa às nove.</p></main>");
  aheadMs += 2 * 3_600_000;
  expect(await pass(true)).toEqual([]);
  expect(await keptOf(tenant, talk)).toMatchObject([{ state: "ANSWERS", problem: null }]);
  expect(await found(tenant, talk, "quando começa o show")).toHaveLength(1);
});

it("stops trying a link that fails after a day, tells its owner why, and never tells the Console", async () =>
{
  const tenant = newTenant();
  const talk = { person: randomUUID(), groups: [] };
  const down = "https://exemplo.test/fora";
  const gone = "https://exemplo.test/sumiu";
  pages.set(down, new FetchRefusedError("NETWORK", "The site could not be reached"));
  await keepLink(tenant, talk, down);
  await keepLink(tenant, talk, gone);
  await pass();
  expect(await keptOf(tenant, talk)).toMatchObject([
    { address: down, state: "READING", problem: "NOT_OPENED" },
    { address: gone, state: "NOT_READ", problem: "NOT_OPENED" },
  ]);
  for (const caller of [{}, talk])
  {
    expect(await call("/mcp/platform", tenant, caller, "list_source_problems", {}, ProblemsSchema)).toEqual({
      problems: [],
    });
  }
  aheadMs += 25 * 3_600_000;
  await pass();
  expect(await keptOf(tenant, talk)).toMatchObject([{ state: "NOT_READ" }, { state: "NOT_READ" }]);
  const tries = fetched.length;
  aheadMs += 30 * 86_400_000;
  await pass();
  expect(fetched).toHaveLength(tries);
});

it("tells a search what its owners keep that does not answer, and nobody else", async () =>
{
  const tenant = newTenant();
  const p = randomUUID();
  const group = randomUUID();
  const gone = "https://exemplo.test/sumiu";
  await keepLink(tenant, { person: p, groups: [] }, gone);
  await pass();
  await keepDocument(tenant, { person: p, groups: [] }, "apolice.pdf", "O seguro cobre vidro.");
  await keepDocument(tenant, { group }, "escala.pdf", "A escala muda na sexta.");
  const unread = async (talk: Conversation) =>
    (await call("/mcp", tenant, talk, "search", { question: "seguro" }, SearchSchema))["notAnswering"];
  const failed = { name: gone, state: "NOT_READ", problem: "NOT_OPENED" };
  const file = { name: "apolice.pdf", state: "READING", problem: null };
  const ofGroup = { name: "escala.pdf", state: "READING", problem: null };
  expect(await unread({ person: p, groups: [] })).toEqual([file, failed]);
  // Alone, also what the groups keep; in the group, only what is the group's.
  expect(await unread({ person: p, groups: [group] })).toEqual([ofGroup, file, failed]);
  expect(await unread({ person: p, groups: [], group })).toEqual([ofGroup]);
  const others: readonly Conversation[] = [
    { person: randomUUID(), groups: [] },
    { group: randomUUID() },
    { person: p, groups: [group], agent: "another" },
    {},
    // A work run does not say the groups.
    { person: p },
    { person: p, groups: [group], byApp: true },
  ];
  for (const talk of others) expect(await unread(talk), JSON.stringify(talk)).toBeUndefined();
  await pass();
  expect(await unread({ person: p, groups: [group] })).toEqual([failed]);
  expect(await found(tenant, { person: p, groups: [group] }, "seguro")).toHaveLength(1);
  for (let place = 0; place < 12; place += 1)
  {
    await keepLink(tenant, { person: p, groups: [] }, `https://exemplo.test/${String(place)}`);
  }
  const newest = Array.from({ length: 10 }, (_, place) => `https://exemplo.test/${String(11 - place)}`);
  expect(await unread({ person: p, groups: [] })).toEqual(
    newest.map((name) => ({ name, state: "READING", problem: null })),
  );
});

it("keeps no more than the limit, also when two come at once, and counts each owner alone", async () =>
{
  const tenant = newTenant();
  const p = { person: randomUUID(), groups: [] };
  const answers = await Promise.all(
    [1, 2, 3, 4].map((place) => keepLink(tenant, p, `https://exemplo.test/${String(place)}`, 2)),
  );
  expect(answers.map(({ status }) => status).sort()).toEqual(["FULL", "FULL", "KEPT", "KEPT"]);
  expect(await ownedBy(p.person)).toBe(2);
  expect((await keepLink(tenant, { person: randomUUID(), groups: [] }, "https://exemplo.test/5", 2)).status)
    .toBe("KEPT");
});

it("forgets for good what the owner kept, and never what somebody else did", async () =>
{
  const tenant = newTenant();
  const p = { person: randomUUID(), groups: [] };
  const q = { person: randomUUID(), groups: [] };
  const { sourceId } = await keepDocument(tenant, p, "exame.pdf", "O exame deu normal.");
  await pass();
  const before = await rowsOf(tenant);
  expect(before).toMatchObject({ source: 1, document: 1, passage: 1, document_original: 1 });
  expect(await call("/mcp/platform", tenant, q, "forget_kept", { sourceId }, DoneSchema)).toEqual({
    done: false,
  });
  expect(await rowsOf(tenant)).toEqual(before);
  expect(await found(tenant, p, "exame normal")).toHaveLength(1);
  expect(await call("/mcp/platform", tenant, p, "forget_kept", { sourceId }, DoneSchema)).toEqual({
    done: true,
  });
  expect(await rowsOf(tenant)).toEqual(nothingLeft);
  expect(await call("/mcp/platform", tenant, p, "forget_kept", { sourceId }, DoneSchema)).toEqual({
    done: false,
  });
});

it("refuses to keep, list or forget for nobody, and a header that is not an id", async () =>
{
  const tenant = newTenant();
  for (
    const talk of [{}, { person: randomUUID() }, { person: randomUUID(), groups: [], byApp: true as const }]
  )
  {
    await expect(keepLink(tenant, talk, "https://exemplo.test/x")).rejects.toThrow("must name the person");
    await expect(keptOf(tenant, talk)).rejects.toThrow("must name the person");
  }
  const refused = await fetch(new URL("/mcp/platform", url), {
    method: "POST",
    headers: headersOf(tenant, { person: "not-an-id", groups: [] }),
  });
  expect(refused.status).toBe(400);
  expect((await rowsOf(tenant))["source"]).toBe(0);
});

it("leaves nothing of a person, a group, an agent or a tenant that is erased, by the superuser's count", async () =>
{
  const tenant = newTenant();
  const p = randomUUID();
  const q = randomUUID();
  const group = randomUUID();
  const person = { person: p, groups: [group] };
  await customerNote(tenant, "A loja abre às nove.");
  await keepDocument(tenant, person, "a.pdf", "O contrato vence em maio.");
  await keepLink(tenant, person, "https://exemplo.test/sumiu");
  await keepDocument(tenant, { person: q, groups: [] }, "b.pdf", "O contrato vence em junho.");
  await keepDocument(tenant, { group }, "c.pdf", "O contrato vence em julho.");
  await keepDocument(
    tenant,
    { person: q, groups: [], agent: "agent-two" },
    "d.pdf",
    "O contrato vence em agosto.",
  );
  await pass();
  const erase = (name: string, input: Record<string, unknown>, who: Conversation = {}) =>
    call("/mcp/platform", tenant, who, name, input, ErasedSchema);

  // An id of the platform's own, which may be any text, owns nothing.
  expect(await erase("erase_person", { personId: "someone-of-the-app" })).toEqual({ erased: 0 });
  expect(await erase("erase_person", { personId: p })).toEqual({ erased: 2 });
  expect([await ownedBy(p), await ownedBy(q), await ownedBy(group)]).toEqual([0, 2, 1]);
  expect(await rowsOf(tenant)).toMatchObject({ source: 4, document: 4, source_problem: 0 });
  expect(await erase("erase_person", { personId: p })).toEqual({ erased: 0 });

  expect(await erase("erase_group", { groupId: group })).toEqual({ erased: 1 });
  expect(await ownedBy(group)).toBe(0);

  expect(await erase("erase_agent", {})).toEqual({ erased: 1 });
  expect(await ownedBy(q)).toBe(1);
  expect(await rowsOf(tenant)).toMatchObject({ source: 2, document: 2 });

  await erase("erase_tenant", {});
  expect(await rowsOf(tenant)).toEqual(nothingLeft);
});

it("tells the customer nothing of what a person keeps: no disagreement, no use and no note about it", async () =>
{
  const tenant = newTenant();
  const talk = { person: randomUUID(), groups: [] };
  await customerNote(tenant, "O aluguel da sala custa cem reais.");
  await customerNote(tenant, "O aluguel da sala custa noventa reais.");
  await keepDocument(tenant, talk, "proposta.pdf", "O aluguel da sala custa oitenta reais.");
  await pass();
  const passages = (await found(tenant, talk, "aluguel da sala")).map(({ key, text, version }) => ({
    text,
    seen: { key, version },
  }));
  const own = passages.find(({ text }) => text.includes("oitenta"))?.seen;
  const [one, two] = passages.filter(({ text }) => !text.includes("oitenta")).map(({ seen }) => seen);
  if (own === undefined || one === undefined || two === undefined) throw new Error("A passage is missing");
  const disagree = (question: string, pair: readonly unknown[], who: Conversation) =>
    call("/mcp/platform", tenant, who, "record_unanswered", {
      question,
      kind: "DISAGREEMENT",
      passages: pair,
    }, DoneSchema);
  for (const who of [{}, talk])
  {
    await disagree("da pessoa", [own, one], who);
    await disagree("da pessoa", [one, own], who);
    const use = { turnRef: randomUUID(), passages: [own, one] };
    expect(await call("/mcp/platform", tenant, who, "record_use", use, RecordedSchema)).toEqual({
      recorded: 1,
    });
  }
  await disagree("do cliente", [one, two], {});
  const { questions } = await call("/mcp/platform", tenant, {}, "list_unanswered", {}, QuestionsSchema);
  expect(questions.map(({ question }) => question)).toEqual(["do cliente"]);
  await expect(
    call("/mcp/platform", tenant, talk, "add_note", {
      text: "Custa setenta reais.",
      language: "portuguese",
      replaces: own,
    }, AnythingSchema),
  ).rejects.toThrow();
});

it("hides an owned source by the database itself, for a query that forgets the owner", async () =>
{
  const tenant = newTenant();
  const owner = randomUUID();
  await keepDocument(tenant, { person: owner, groups: [] }, "x.pdf", "Texto.");
  const service = new pg.Client({ connectionString: environment.connectionUrl("knowledge") });
  await service.connect();
  try
  {
    const count = async (owners: string | null, every: string | null): Promise<number> =>
    {
      await service.query(
        `SELECT set_config('app.platform_id', $1, false), set_config('app.tenant_id', $2, false),
           set_config('app.owner_ids', $3, false), set_config('app.every_owner', $4, false)`,
        [platformId, tenant, owners ?? "", every ?? ""],
      );
      return (await service.query<CountRow>("SELECT count(*)::int AS count FROM source")).rows[0]?.count
        ?? -1;
    };
    expect(await count(null, null)).toBe(0);
    expect(await count(randomUUID(), null)).toBe(0);
    expect(await count(`${randomUUID()},${owner}`, null)).toBe(1);
    expect(await count(null, "on")).toBe(1);
    await count(randomUUID(), null);
    // Nor does a transaction write for an owner that it does not name.
    await expect(service.query(
      `INSERT INTO source (kind, address, language, owner_id) VALUES ('FILE', 'y.pdf', 'portuguese', $1)`,
      [owner],
    )).rejects.toThrow("row-level security");
  }
  finally
  {
    await service.end();
  }
});
