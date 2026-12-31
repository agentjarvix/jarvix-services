import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type {
  KnowledgeScope,
  PassageToSave,
  SavedVersion,
} from "../../../src/domain/repositories/i-knowledge-repository.ts";
import { knowledgeMcpHttpServer } from "../../../src/infrastructure/mcp/knowledge-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import {
  PostgreSqlKnowledge,
  searchTextLimit,
} from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import { footerVersion, pageVersion, readPage } from "../../../src/infrastructure/web/html-page-reader.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The Knowledge Base on its real store: what it keeps, what a search finds, and who sees it. Every document is made up. */
const platformId = `app-${randomUUID()}`;
const PassageSchema = z.looseObject({
  key: z.string(),
  text: z.string(),
  version: z.int(),
  truncated: z.boolean(),
});
const SearchSchema = z.looseObject({ passages: z.array(PassageSchema) });
const NeighbourSchema = z.looseObject({ key: z.string(), version: z.int(), scanned: z.boolean() });
const ReadSchema = z.looseObject({
  found: z.boolean(),
  passage: PassageSchema.nullable(),
  parents: z.array(z.looseObject({ heading: z.string().nullable() })),
  previous: NeighbourSchema.nullable(),
  next: NeighbourSchema.nullable(),
});

const DocumentPageSchema = z.looseObject({
  found: z.boolean(),
  version: z.int().nullable(),
  current: z.boolean(),
  passages: z.array(z.looseObject({ key: z.string(), text: z.string() })),
  nextCursor: z.string().nullable(),
  totalPassages: z.int(),
});

const DocumentListSchema = z.looseObject({
  documents: z.array(
    z.looseObject({
      document: z.string(),
      address: z.string(),
      title: z.string().nullable(),
      version: z.int(),
      characters: z.int(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

interface SourceRow
{
  readonly source_id: string;
}

interface VersionRow
{
  readonly number: number;
  readonly closed: boolean;
}

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let store: PostgreSqlKnowledge;
let url: URL;
let close: () => Promise<void>;
let application: pg.Pool;
let owner: pg.Pool;

const verify: AccessVerifier = (access) =>
  access === "access-of-app"
    ? Promise.resolve(platformId)
    : Promise.reject(new AccessRefused("signature"));

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  application = new pg.Pool({ connectionString: environment.connectionUrl("knowledge") });
  owner = new pg.Pool({ connectionString: environment.connectionUrl("knowledge_owner") });
  database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool: application }),
    plugins: [new CamelCasePlugin()],
  });
  store = new PostgreSqlKnowledge(database);
  const server = knowledgeMcpHttpServer({
    verify,
    trustedClients: new Set(),
    log: () => undefined,
    knowledge: store,
    uploadHost: null,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}/mcp`);
  close = () => new Promise((resolve) => server.close(() => resolve()));
}, 300000);

afterAll(async () =>
{
  await close();
  await database.destroy();
  await owner.end();
  await environment.stop();
}, 300000);

function scopeOf(tenantId: string): KnowledgeScope
{
  return { platformId, tenantId };
}

async function tool<Schema extends z.ZodType>(
  tenant: string,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          authorization: "Bearer access-of-app",
          "x-jarvix-platform": platformId,
          "x-jarvix-tenant": tenant,
          // The agent is another id than the customer: the knowledge is kept by the customer, never by the agent.
          "x-jarvix-agent": `agent-of-${tenant}`,
        },
      },
    }),
  );
  try
  {
    return schema.parse((await client.callTool({ name, arguments: input })).structuredContent);
  }
  finally
  {
    await client.close();
  }
}

const municipalCode: readonly PassageToSave[] = [
  {
    path: "cap-1",
    parentPath: null,
    heading: "Capítulo I: dos serviços",
    text: "Dos serviços ao cidadão.",
    scanned: false,
  },
  {
    path: "cap-1/art-1",
    parentPath: "cap-1",
    heading: "Art. 1º",
    text: "A certidão de nascimento é emitida pelo cartório, mediante apresentação de documento com foto.",
    scanned: false,
  },
  {
    path: "cap-1/art-2",
    parentPath: "cap-1",
    heading: "Art. 2º",
    text: "A coleta de lixo reciclável acontece às terças e quintas, em todos os bairros.",
    scanned: false,
  },
  {
    path: "cap-1/art-3",
    parentPath: "cap-1",
    heading: "Art. 3º",
    text: "O alvará de funcionamento deve ser renovado todos os anos.",
    scanned: true,
  },
];

async function keep(
  scope: KnowledgeScope,
  language: "portuguese" | "english",
  address: string,
  textHash: string,
  passages: readonly PassageToSave[],
): Promise<SavedVersion>
{
  const sourceId = await store.addSource(scope, { kind: "SITE", address, language });
  return store.saveVersion(scope, { sourceId, address, title: null, textHash, scanned: false, passages });
}

it("finds a text with accents by a question without them, and the other way round", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  await keep(scopeOf(tenant), "portuguese", "https://example.test/codigo", "h1", municipalCode);
  const withoutAccents = await tool(tenant, "search", { question: "certidao de nascimento" }, SearchSchema);
  expect(withoutAccents.passages[0]?.text).toContain("certidão de nascimento");
  const withAccents = await tool(
    tenant,
    "search",
    { question: "Quando é a coleta de lixo reciclável?" },
    SearchSchema,
  );
  expect(withAccents.passages[0]?.text).toContain("coleta de lixo");
  // The text without accents is found by a question with them as well.
  await keep(scopeOf(tenant), "portuguese", "https://example.test/avisos", "h2", [
    {
      path: "aviso",
      parentPath: null,
      heading: null,
      text: "Matricula escolar aberta ate sexta.",
      scanned: false,
    },
  ]);
  const accentedQuestion = await tool(tenant, "search", { question: "matrícula escolar" }, SearchSchema);
  expect(accentedQuestion.passages[0]?.text).toContain("Matricula escolar");
});

it("finds a text by the language of its source", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  await keep(scopeOf(tenant), "english", "https://example.test/shop", "h1", [
    {
      path: "returns",
      parentPath: null,
      heading: "Returns",
      text: "Items may be returned within thirty days.",
      scanned: false,
    },
  ]);
  const found = await tool(tenant, "search", { question: "can I return an item" }, SearchSchema);
  expect(found.passages[0]?.text).toContain("returned within thirty days");
});

it("shows a tenant its own documents only, in a search and in a read", async () =>
{
  const mine = `tenant-${randomUUID()}`;
  const other = `tenant-${randomUUID()}`;
  const saved = await keep(scopeOf(mine), "portuguese", "https://example.test/codigo", "h1", municipalCode);
  const key = `d_${saved.documentId}/cap-1/art-2`;
  expect((await tool(mine, "search", { question: "coleta de lixo" }, SearchSchema)).passages).toHaveLength(1);
  expect((await tool(other, "search", { question: "coleta de lixo" }, SearchSchema)).passages).toHaveLength(
    0,
  );
  expect((await tool(other, "read", { key }, ReadSchema)).found).toBe(false);
  expect((await tool(mine, "read", { key }, ReadSchema)).found).toBe(true);
  // The login of the service sees nothing when a call names no tenant.
  const unscoped = await application.query("SELECT count(*)::int AS count FROM passage");
  expect(unscoped.rows[0]).toEqual({ count: 0 });
});

it("answers with the version in force only, keeps the key through a new version and never makes one from the same text", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const first = await keep(scopeOf(tenant), "portuguese", "https://example.test/codigo", "h1", municipalCode);
  expect(first).toMatchObject({ version: 1, changed: true });
  const source = await owner.query<SourceRow>("SELECT source_id FROM document WHERE id = $1", [
    first.documentId,
  ]);
  const sourceId = source.rows[0]?.source_id;
  if (sourceId === undefined) throw new Error("The document has no source");
  const same = await store.saveVersion(scopeOf(tenant), {
    sourceId,
    address: "https://example.test/codigo",
    title: null,
    textHash: "h1",
    scanned: false,
    passages: municipalCode,
  });
  expect(same).toMatchObject({ version: 1, changed: false });
  const changedPassages = municipalCode.map((passage) =>
    passage.path === "cap-1/art-2"
      ? { ...passage, text: "A coleta de lixo reciclável acontece às segundas e sextas." }
      : passage
  );
  const second = await store.saveVersion(scopeOf(tenant), {
    sourceId,
    address: "https://example.test/codigo",
    title: null,
    textHash: "h2",
    scanned: false,
    passages: changedPassages,
  });
  expect(second).toMatchObject({ documentId: first.documentId, version: 2, changed: true });
  const found = await tool(tenant, "search", { question: "coleta de lixo reciclavel" }, SearchSchema);
  expect(found.passages).toHaveLength(1);
  expect(found.passages[0]).toMatchObject({ version: 2, key: `d_${first.documentId}/cap-1/art-2` });
  expect(found.passages[0]?.text).toContain("segundas e sextas");
  // The old version is kept, and no longer answers.
  const versions = await owner.query<VersionRow>(
    "SELECT number, closed_at IS NOT NULL AS closed FROM document_version WHERE document_id = $1 ORDER BY number",
    [first.documentId],
  );
  expect(versions.rows).toEqual([{ number: 1, closed: true }, { number: 2, closed: false }]);
});

it("reads a passage with the headings above it and one neighbour on each side", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const saved = await keep(scopeOf(tenant), "portuguese", "https://example.test/codigo", "h1", municipalCode);
  const read = await tool(tenant, "read", { key: `d_${saved.documentId}/cap-1/art-2` }, ReadSchema);
  expect(read.passage?.text).toContain("coleta de lixo");
  expect(read.parents.map((parent) => parent.heading)).toEqual(["Capítulo I: dos serviços"]);
  expect(read.previous).toMatchObject({
    key: `d_${saved.documentId}/cap-1/art-1`,
    version: 1,
    scanned: false,
  });
  expect(read.next).toMatchObject({
    key: `d_${saved.documentId}/cap-1/art-3`,
    version: 1,
    scanned: true,
  });
  const missing = await tool(tenant, "read", { key: `d_${saved.documentId}/cap-9` }, ReadSchema);
  expect(missing).toMatchObject({ found: false, passage: null });
});

it("keeps a search to five passages and cuts a long text, which a read gives whole", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const many: PassageToSave[] = Array.from({ length: 12 }, (_unused, index) => ({
    path: `item-${String(index)}`,
    parentPath: null,
    heading: null,
    text: `Horário do posto de saúde número ${String(index)}. ${
      "Atendimento geral. ".repeat(index === 0 ? 400 : 1)
    }`,
    scanned: false,
  }));
  const saved = await keep(scopeOf(tenant), "portuguese", "https://example.test/postos", "h1", many);
  const found = await tool(tenant, "search", { question: "horario do posto de saude" }, SearchSchema);
  expect(found.passages).toHaveLength(5);
  const long = found.passages.find((passage) => passage.key === `d_${saved.documentId}/item-0`);
  if (long !== undefined)
  {
    expect(long.truncated).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(searchTextLimit);
  }
  const whole = await tool(tenant, "read", { key: `d_${saved.documentId}/item-0` }, ReadSchema);
  expect(whole.passage?.text.length).toBeGreaterThan(searchTextLimit);
});

it("puts a short passage that answers the question ahead of a long one that only mentions its words", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const filler = "Texto geral sobre vários assuntos da prefeitura e dos seus setores. ".repeat(60);
  const saved = await keep(scopeOf(tenant), "portuguese", "https://example.test/guia", "h1", [
    {
      path: "longo",
      parentPath: null,
      heading: null,
      text: `${filler} Ao final, cita a vacinação infantil e o calendário. ${filler}`,
      scanned: false,
    },
    {
      path: "curto",
      parentPath: null,
      heading: null,
      text: "Vacinação infantil: calendário e locais.",
      scanned: false,
    },
  ]);
  const found = await tool(tenant, "search", { question: "calendário da vacinação infantil" }, SearchSchema);
  expect(found.passages.map((passage) => passage.key)).toEqual([
    `d_${saved.documentId}/curto`,
    `d_${saved.documentId}/longo`,
  ]);
});

it("refuses a call with no access", async () =>
{
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: "{}",
  });
  await response.arrayBuffer();
  expect(response.status).toBe(401);
});

it("gives the file that a document was read from as it came, by the key of any passage, and only the one in force", async () =>
{
  const scope = scopeOf(`tenant-${randomUUID()}`);
  const address = "https://exemplo.test/ficha.pdf";
  const sourceId = await store.addSource(scope, { kind: "FILE", address, language: "portuguese" });
  const save = (textHash: string, content: Uint8Array): Promise<SavedVersion> =>
    store.saveVersion(scope, {
      sourceId,
      address,
      title: null,
      textHash,
      scanned: false,
      passages: municipalCode,
      original: { contentType: "application/pdf", content },
    });
  await save("first", Buffer.from("%PDF-1"));
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x0a]);
  const { documentId } = await save("second", bytes);
  const get = (key: string, tenant = scope.tenantId, method = "GET"): Promise<Response> =>
    fetch(new URL(`/originals/${encodeURIComponent(key)}`, url), {
      method,
      headers: {
        authorization: "Bearer access-of-app",
        "x-jarvix-platform": platformId,
        "x-jarvix-tenant": tenant,
      },
    });
  for (const key of [`d_${documentId}`, `d_${documentId}/cap-1/art-2`])
  {
    const response = await get(key);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  }
  const page = await keep(scope, "portuguese", "https://exemplo.test/codigo", "page", municipalCode);
  const refused = [
    await get(`d_${documentId}`, `tenant-${randomUUID()}`),
    await get(`d_${page.documentId}`),
    await get(`d_${randomUUID()}`),
    await get("ficha.pdf"),
    await fetch(new URL("/originals/%ff", url), {
      headers: {
        authorization: "Bearer access-of-app",
        "x-jarvix-platform": platformId,
        "x-jarvix-tenant": scope.tenantId,
      },
    }),
    await get(`d_${documentId}`, scope.tenantId, "DELETE"),
    await fetch(new URL(`/originals/d_${documentId}`, url)),
  ];
  expect(refused.map(({ status }) => status)).toEqual([404, 404, 404, 404, 404, 405, 401]);
  await store.removeSource(scope, sourceId);
  expect((await get(`d_${documentId}`)).status).toBe(404);
});

it("gives an original only to the agents its source answers for, names the file when it has a name, and keeps the call with no agent as it was", async () =>
{
  const scope = scopeOf(`tenant-${randomUUID()}`);
  const bytes = Buffer.from("%PDF-1 ficha");
  const save = async (
    address: string,
    title: string | null,
    agentIds?: readonly string[],
  ): Promise<string> =>
  {
    const sourceId = await store.addSource(scope, {
      kind: "FILE",
      address,
      language: "portuguese",
      ...(agentIds === undefined ? {} : { agentIds }),
    });
    const { documentId } = await store.saveVersion(scope, {
      sourceId,
      address,
      title,
      textHash: address,
      scanned: false,
      passages: municipalCode,
      original: { contentType: "application/pdf", content: bytes },
    });
    return `d_${documentId}`;
  };
  const limited = await save("https://exemplo.test/Ficha%20de%20cadastro.pdf", null, ["agent-one"]);
  const open = await save("https://exemplo.test/arquivo", null);
  const titled = await save("https://exemplo.test/arquivo-dois", "Termo de uso");
  // A name that decodes to a line break cannot travel in a header: the file still answers, named by its title.
  const broken = await save("https://exemplo.test/a%0Ab.pdf", "Ficha quebrada");
  const get = (key: string, agent?: string): Promise<Response> =>
    fetch(new URL(`/originals/${encodeURIComponent(key)}`, url), {
      headers: {
        authorization: "Bearer access-of-app",
        "x-jarvix-platform": platformId,
        "x-jarvix-tenant": scope.tenantId,
        ...(agent === undefined ? {} : { "x-jarvix-agent": agent }),
      },
    });

  // The agent the source answers for gets the same bytes; another agent gets what a read of the document would: nothing.
  const allowed = await get(limited, "agent-one");
  expect(allowed.status).toBe(200);
  expect(Buffer.from(await allowed.arrayBuffer()).equals(bytes)).toBe(true);
  expect((await get(limited, "agent-two")).status).toBe(404);
  // A call for the whole customer names no agent, and sees every source, as before.
  expect((await get(limited)).status).toBe(200);
  // A source with no list answers for every agent.
  expect((await get(open, "agent-two")).status).toBe(200);

  // The file's own name: from the address when it has an extension, in a form any name can travel in.
  expect((await get(limited, "agent-one")).headers.get("content-disposition")).toBe(
    "attachment; filename=\"Ficha de cadastro.pdf\"; filename*=UTF-8''Ficha%20de%20cadastro.pdf",
  );
  // With no extension in the address, the title is the name; with neither, there is no header.
  expect((await get(titled)).headers.get("content-disposition")).toBe(
    "attachment; filename=\"Termo de uso\"; filename*=UTF-8''Termo%20de%20uso",
  );
  expect((await get(open)).headers.get("content-disposition")).toBeNull();
  const brokenAnswer = await get(broken);
  expect(brokenAnswer.status).toBe(200);
  expect(brokenAnswer.headers.get("content-disposition")).toBe(
    "attachment; filename=\"Ficha quebrada\"; filename*=UTF-8''Ficha%20quebrada",
  );
});

it("never hands over the original of a reading that waits to be confirmed, only the one that answers", async () =>
{
  const scope = scopeOf(`tenant-${randomUUID()}`);
  const address = "https://sistema.exemplo.test/ficha.pdf";
  const sourceId = await store.addSource(scope, { kind: "SITE", address, language: "portuguese" });
  const waits = (text: string): Promise<SavedVersion> =>
    store.saveVersion(scope, {
      sourceId,
      address,
      title: "Ficha",
      textHash: text,
      scanned: false,
      passages: [{ path: "p-1", parentPath: null, heading: null, text, scanned: false }],
      original: { contentType: "application/pdf", content: Buffer.from(text) },
      confirmation: { kind: "WAITS" },
    });
  const first = await waits("primeira");
  const get = (): Promise<Response> =>
    fetch(new URL(`/originals/d_${first.documentId}`, url), {
      headers: {
        authorization: "Bearer access-of-app",
        "x-jarvix-platform": platformId,
        "x-jarvix-tenant": scope.tenantId,
      },
    });
  expect((await get()).status).toBe(404);
  await store.decideVersions(scope, [first.versionId], "CONFIRMED", "person-a");
  expect(await (await get()).text()).toBe("primeira");
  const second = await waits("segunda");
  expect(await (await get()).text()).toBe("primeira");
  await store.decideVersions(scope, [second.versionId], "CONFIRMED", "person-a");
  expect(await (await get()).text()).toBe("segunda");
});

/** A page of a made-up site: its own text, and the footer every page of the site repeats. */
function sitePage(name: string, text: string, footer: string): string
{
  return `<html><head><title>${name}</title></head><body><main><h1>${name}</h1><p>${text}</p></main><footer>${footer}</footer></body></html>`;
}

it("keeps the footer of a site once, however many pages repeat it, and answers from it; another site's footer stays apart", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const scope = scopeOf(tenant);
  const origin = "https://academia.example.test";
  const gym = "Horário de funcionamento da academia: segunda a sexta das 6h às 22h. Rua das Palmeiras, 100.";
  const sourceId = await store.addSource(scope, {
    kind: "SITE",
    address: `${origin}/`,
    language: "portuguese",
  });
  const saved: SavedVersion[] = [];
  for (const name of ["Início", "Planos", "Contato"])
  {
    const read = readPage(sitePage(name, `Texto da página ${name}.`, gym), "portuguese");
    const version = pageVersion(sourceId, `${origin}/${name.toLowerCase()}`, read);
    expect(version).not.toBeNull();
    if (version !== null) await store.saveVersion(scope, version);
    saved.push(await store.saveVersion(scope, footerVersion(sourceId, origin, read.footer ?? "")));
  }
  expect(saved.map((version) => [version.version, version.changed])).toEqual([
    [1, true],
    [1, false],
    [1, false],
  ]);
  const hours = await tool(
    tenant,
    "search",
    { question: "horário de funcionamento da academia" },
    SearchSchema,
  );
  expect(hours.passages.filter((passage) => passage.text.includes("6h às 22h"))).toHaveLength(1);
  const other = await store.addSource(scope, {
    kind: "SITE",
    address: "https://clinica.example.test/",
    language: "portuguese",
  });
  await store.saveVersion(
    scope,
    footerVersion(
      other,
      "https://clinica.example.test",
      "Horário de atendimento da clínica: terça a sábado, das 9h às 17h.",
    ),
  );
  const both = await tool(tenant, "search", { question: "atendimento horário" }, SearchSchema);
  expect(both.passages.filter((passage) => passage.text.includes("6h às 22h"))).toHaveLength(1);
  expect(both.passages.filter((passage) => passage.text.includes("9h às 17h"))).toHaveLength(1);
  const changed = readPage(
    sitePage("Início", "Texto.", "Horário de funcionamento da academia: sábados das 8h às 12h."),
    "portuguese",
  );
  const next = await store.saveVersion(scope, footerVersion(sourceId, origin, changed.footer ?? ""));
  expect(next).toMatchObject({ version: 2, changed: true });
  const now = await tool(
    tenant,
    "search",
    { question: "horário de funcionamento da academia" },
    SearchSchema,
  );
  expect(now.passages.some((passage) => passage.text.includes("6h às 22h"))).toBe(false);
});

/** A document of `count` passages of the same size, each with its own text. */
function longDocument(count: number, size: number, tag: string): readonly PassageToSave[]
{
  return Array.from({ length: count }, (_, index) => ({
    path: `part-${String(index).padStart(3, "0")}`,
    parentPath: null,
    heading: `Part ${String(index)}`,
    text: `${tag} ${String(index)} `.padEnd(size, "x"),
    scanned: false,
  }));
}

async function pagesOf(
  tenant: string,
  document: string,
): Promise<readonly z.infer<typeof DocumentPageSchema>[]>
{
  const pages: z.infer<typeof DocumentPageSchema>[] = [];
  let cursor: string | null = null;
  do
  {
    const page: z.infer<typeof DocumentPageSchema> = await tool(
      tenant,
      "read_document",
      cursor === null ? { document } : { document, cursor },
      DocumentPageSchema,
    );
    pages.push(page);
    cursor = page.nextCursor;
  }
  while (cursor !== null && pages.length < 50);
  return pages;
}

it("reads a whole document page by page, with no gap and no repeat, and a whole passage key names the document", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const passages = longDocument(130, 300, "clause");
  const saved = await keep(scopeOf(tenant), "english", "https://example.test/long", "long1", passages);
  const document = `d_${saved.documentId}`;
  const pages = await pagesOf(tenant, document);
  expect(pages.length).toBeGreaterThan(2);
  const keys = pages.flatMap((page) => page.passages.map((passage) => passage.key));
  expect(keys).toEqual(passages.map((passage) => `${document}/${passage.path}`));
  expect(pages.every((page) => page.found && page.current && page.totalPassages === 130)).toBe(true);
  expect(pages.at(-1)?.nextCursor).toBeNull();
  for (const page of pages) expect(page.passages.length).toBeLessThanOrEqual(50);
  const byPassageKey = await tool(tenant, "read_document", { document: keys[7] ?? "" }, DocumentPageSchema);
  expect(byPassageKey.passages[0]?.key).toBe(keys[0]);
});

it("never gives a page more than about 12,000 characters, but a passage larger than that goes out whole", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const passages = [
    ...longDocument(2, 15000, "big"),
    ...longDocument(30, 1000, "small").map((passage) => ({
      ...passage,
      path: `s-${passage.path}`,
    })),
  ];
  const saved = await keep(scopeOf(tenant), "english", "https://example.test/mixed", "mixed1", passages);
  const pages = await pagesOf(tenant, `d_${saved.documentId}`);
  expect(pages[0]?.passages).toHaveLength(1);
  expect(pages[0]?.passages[0]?.text).toHaveLength(15000);
  expect(pages[1]?.passages).toHaveLength(1);
  expect(pages.flatMap((page) => page.passages)).toHaveLength(32);
  for (const page of pages.slice(2))
  {
    expect(page.passages.reduce((sum, p) => sum + p.text.length, 0)).toBeLessThanOrEqual(12000);
  }
});

it("refuses the document and the cursor of another tenant, a removed source, and a cursor that is not valid", async () =>
{
  const mine = `tenant-${randomUUID()}`;
  const other = `tenant-${randomUUID()}`;
  const address = "https://example.test/mine";
  const sourceId = await store.addSource(scopeOf(mine), { kind: "SITE", address, language: "english" });
  const saved = await store.saveVersion(scopeOf(mine), {
    sourceId,
    address,
    title: "Mine",
    textHash: "m1",
    scanned: false,
    passages: longDocument(80, 400, "mine"),
  });
  const document = `d_${saved.documentId}`;
  const first = await tool(mine, "read_document", { document }, DocumentPageSchema);
  expect(first.found).toBe(true);
  expect(first.nextCursor).not.toBeNull();
  expect((await tool(other, "read_document", { document }, DocumentPageSchema)).found).toBe(false);
  expect(
    (await tool(other, "read_document", { document, cursor: first.nextCursor ?? "" }, DocumentPageSchema))
      .found,
  )
    .toBe(false);
  expect((await tool(mine, "read_document", { document, cursor: "not-a-cursor" }, DocumentPageSchema)).found)
    .toBe(false);
  expect((await tool(mine, "read_document", { document: "d_nothing" }, DocumentPageSchema)).found).toBe(
    false,
  );
  await store.removeSource(scopeOf(mine), sourceId);
  expect((await tool(mine, "read_document", { document }, DocumentPageSchema)).found).toBe(false);
});

it("finishes the version it started with when a new one replaces it, saying it is no longer current", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const scope = scopeOf(tenant);
  const address = "https://example.test/changing";
  const sourceId = await store.addSource(scope, { kind: "SITE", address, language: "english" });
  const first = await store.saveVersion(scope, {
    sourceId,
    address,
    title: null,
    textHash: "c1",
    scanned: false,
    passages: longDocument(100, 300, "old"),
  });
  const document = `d_${first.documentId}`;
  const page1 = await tool(tenant, "read_document", { document }, DocumentPageSchema);
  expect(page1.current).toBe(true);
  await store.saveVersion(scope, {
    sourceId,
    address,
    title: null,
    textHash: "c2",
    scanned: false,
    passages: longDocument(100, 300, "new"),
  });
  const rest: z.infer<typeof DocumentPageSchema>[] = [];
  let cursor = page1.nextCursor;
  while (cursor !== null)
  {
    const page: z.infer<typeof DocumentPageSchema> = await tool(
      tenant,
      "read_document",
      { document, cursor },
      DocumentPageSchema,
    );
    rest.push(page);
    cursor = page.nextCursor;
  }
  const pinned = [...page1.passages, ...rest.flatMap((page) => page.passages)];
  expect(pinned).toHaveLength(100);
  expect(pinned.every((passage) => passage.text.startsWith("old"))).toBe(true);
  expect(rest.every((page) => page.version === 1 && !page.current)).toBe(true);
  const again = await tool(tenant, "read_document", { document }, DocumentPageSchema);
  expect(again.version).toBe(2);
  expect(again.current).toBe(true);
  expect(again.passages[0]?.text.startsWith("new")).toBe(true);
});

it("lists the documents of a source ordered by address, a hundred to a page, with title, version and size", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const scope = scopeOf(tenant);
  const sourceId = await store.addSource(scope, {
    kind: "SITE",
    address: "https://example.test/",
    language: "english",
  });
  const wanted: string[] = [];
  for (let index = 0; index < 130; index += 1)
  {
    const address = `https://example.test/page-${String(index).padStart(3, "0")}`;
    wanted.push(address);
    await store.saveVersion(scope, {
      sourceId,
      address,
      title: `Page ${String(index)}`,
      textHash: `list-${String(index)}`,
      scanned: false,
      passages: [
        { path: "a", parentPath: null, heading: null, text: "x".repeat(10), scanned: false },
        { path: "b", parentPath: null, heading: null, text: "y".repeat(5), scanned: false },
      ],
    });
  }
  const first = await tool(tenant, "list_documents", { sourceId }, DocumentListSchema);
  expect(first.documents).toHaveLength(100);
  expect(first.nextCursor).not.toBeNull();
  expect(first.documents[0]).toMatchObject({
    address: wanted[0],
    title: "Page 0",
    version: 1,
    characters: 15,
  });
  const second = await tool(
    tenant,
    "list_documents",
    { sourceId, cursor: first.nextCursor ?? "" },
    DocumentListSchema,
  );
  expect(second.nextCursor).toBeNull();
  expect([...first.documents, ...second.documents].map((document) => document.address)).toEqual(wanted);
  const read = await tool(
    tenant,
    "read_document",
    { document: first.documents[0]?.document ?? "" },
    DocumentPageSchema,
  );
  expect(read.passages).toHaveLength(2);
});

it("leaves out removed documents, removed sources and another tenant's source, and a cursor that is not valid", async () =>
{
  const mine = `tenant-${randomUUID()}`;
  const other = `tenant-${randomUUID()}`;
  const scope = scopeOf(mine);
  const sourceId = await store.addSource(scope, {
    kind: "SITE",
    address: "https://example.test/a",
    language: "english",
  });
  const saved = await store.saveVersion(scope, {
    sourceId,
    address: "https://example.test/a/one",
    title: null,
    textHash: "ld1",
    scanned: false,
    passages: longDocument(2, 50, "one"),
  });
  const listed = await tool(mine, "list_documents", { sourceId }, DocumentListSchema);
  expect(listed.documents.map((document) => document.document)).toEqual([`d_${saved.documentId}`]);
  expect((await tool(other, "list_documents", { sourceId }, DocumentListSchema)).documents).toEqual([]);
  expect((await tool(mine, "list_documents", { sourceId, cursor: "nope" }, DocumentListSchema)).documents)
    .toEqual([]);
  expect((await tool(mine, "list_documents", { sourceId: "not-an-id" }, DocumentListSchema)).documents)
    .toEqual([]);
  await owner.query("UPDATE document SET removed_at = now() WHERE id = $1", [saved.documentId]);
  expect((await tool(mine, "list_documents", { sourceId }, DocumentListSchema)).documents).toEqual([]);
  await owner.query("UPDATE document SET removed_at = NULL WHERE id = $1", [saved.documentId]);
  await store.removeSource(scope, sourceId);
  expect((await tool(mine, "list_documents", { sourceId }, DocumentListSchema)).documents).toEqual([]);
});
