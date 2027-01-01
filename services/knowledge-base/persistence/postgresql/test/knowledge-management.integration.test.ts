import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type { PassageHit } from "../../../src/domain/entities/passage.ts";
import { PassageNotInVersionError } from "../../../src/domain/exceptions/passage-not-in-version-error.ts";
import type {
  KnowledgeScope,
  SourceSummary,
} from "../../../src/domain/repositories/i-knowledge-repository.ts";
import { knowledgeMcpHttpServer } from "../../../src/infrastructure/mcp/knowledge-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlKnowledge } from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** What the platform's path changes and erases, on the real store. Every text is made up. */
const platformId = `app-${randomUUID()}`;
const SourceIdSchema = z.looseObject({ sourceId: z.uuid() });
const UploadSchema = z.looseObject({ sourceId: z.uuid(), added: z.boolean() });
const DoneSchema = z.looseObject({ done: z.boolean() });
const ErasedSchema = z.looseObject({ erased: z.int() });
const RecordedSchema = z.looseObject({ recorded: z.int() });
const PassageSchema = z.looseObject({
  key: z.string(),
  text: z.string(),
  version: z.int(),
  saidBy: z.string().nullable(),
  saidAt: z.string().nullable(),
});
const SearchSchema = z.looseObject({ passages: z.array(PassageSchema) });
const SourcesSchema = z.looseObject({
  sources: z.array(z.looseObject({
    id: z.string(),
    kind: z.string(),
    createdAt: z.iso.datetime(),
    checkIntervalSeconds: z.int(),
    removed: z.boolean(),
  })),
});
const UnansweredSchema = z.looseObject({
  questions: z.array(z.looseObject({
    question: z.string(),
    kind: z.string(),
    disagreeing: z.array(z.looseObject({ key: z.string(), version: z.int() })),
  })),
});

interface CountRow
{
  readonly count: number;
}

interface VersionRow
{
  readonly number: number;
  readonly closed: boolean;
}

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let owner: pg.Pool;
let administrator: pg.Pool;
let url: URL;
let close: () => Promise<void>;

const verify: AccessVerifier = (access) =>
  access === "access-of-app"
    ? Promise.resolve(platformId)
    : Promise.reject(new AccessRefused("signature"));

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  database = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("knowledge") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  owner = new pg.Pool({ connectionString: environment.connectionUrl("knowledge_owner") });
  administrator = new pg.Pool({ connectionString: environment.connectionUrl("administrator") });
  const server = knowledgeMcpHttpServer({
    verify,
    trustedClients: new Set(),
    log: () => undefined,
    knowledge: new PostgreSqlKnowledge(database),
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
  await owner.end();
  await administrator.end();
  await environment.stop();
}, 300000);

async function connect(tenant: string, path: "/mcp" | "/mcp/platform"): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, url), {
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
  return client;
}

async function manage<Schema extends z.ZodType>(
  tenant: string,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = await connect(tenant, "/mcp/platform");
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

async function search(tenant: string, question: string): Promise<z.infer<typeof SearchSchema>>
{
  const client = await connect(tenant, "/mcp");
  try
  {
    return SearchSchema.parse(
      (await client.callTool({ name: "search", arguments: { question } })).structuredContent,
    );
  }
  finally
  {
    await client.close();
  }
}

interface TableRow
{
  readonly name: string;
}

/**
 * How many rows of the tenant are left in every table that has a tenant, counted as the server's administrator, whom
 * no row level security binds. The tables come from the catalog, so a table that a later migration adds is counted too.
 */
async function rowsOf(tenant: string): Promise<number>
{
  const tables = await administrator.query<TableRow>(
    `SELECT table_name AS name FROM information_schema.columns
     WHERE table_schema = 'services_knowledge' AND column_name = 'tenant_id'
       AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname = 'services_knowledge')`,
  );
  expect(tables.rows.length).toBeGreaterThanOrEqual(8);
  let total = 0;
  for (const { name } of tables.rows)
  {
    const counted = await administrator.query<CountRow>(
      `SELECT count(*)::int AS count FROM services_knowledge."${name}" WHERE tenant_id = $1`,
      [tenant],
    );
    total += counted.rows[0]?.count ?? 0;
  }
  return total;
}

it("offers the model only the two tools that read, and the platform the tools that change", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const model = await connect(tenant, "/mcp");
  const platform = await connect(tenant, "/mcp/platform");
  try
  {
    const modelTools = (await model.listTools()).tools.map((tool) => tool.name).sort();
    const platformTools = (await platform.listTools()).tools.map((tool) => tool.name);
    expect(modelTools).toEqual(["list_documents", "read", "read_document", "search"]);
    expect(platformTools).toContain("erase_tenant");
    expect(platformTools).toContain("erase_agent");
    expect(platformTools).toContain("erase_group");
    expect(platformTools).toContain("record_use");
    expect(platformTools).not.toContain("search");
  }
  finally
  {
    await model.close();
    await platform.close();
  }
});

it("answers a note at once, answers its correction instead, keeps the old version, and stops answering when it is removed", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const added = await manage(tenant, "add_note", {
    text: "O estacionamento do posto fecha às dezoito horas.",
    language: "portuguese",
    saidById: "person-1",
  }, SourceIdSchema);
  expect((await search(tenant, "estacionamento do posto")).passages[0]?.text).toContain("dezoito");
  expect(
    await manage(tenant, "correct_note", {
      sourceId: added.sourceId,
      text: "O estacionamento do posto fecha às vinte horas.",
    }, DoneSchema),
  )
    .toEqual({ done: true });
  const found = await search(tenant, "estacionamento do posto");
  expect(found.passages).toHaveLength(1);
  expect(found.passages[0]).toMatchObject({ version: 2 });
  expect(found.passages[0]?.text).toContain("vinte");
  const versions = await owner.query<VersionRow>(
    `SELECT v.number, v.closed_at IS NOT NULL AS closed FROM document_version v JOIN document d ON d.id = v.document_id
     WHERE d.source_id = $1 ORDER BY v.number`,
    [added.sourceId],
  );
  expect(versions.rows).toEqual([{ number: 1, closed: true }, { number: 2, closed: false }]);
  expect(await manage(tenant, "remove_source", { sourceId: added.sourceId }, DoneSchema)).toEqual({
    done: true,
  });
  expect((await search(tenant, "estacionamento do posto")).passages).toHaveLength(0);
  expect(await manage(tenant, "correct_note", { sourceId: added.sourceId, text: "Outro texto." }, DoneSchema))
    .toEqual({ done: false });
  expect(await manage(tenant, "remove_source", { sourceId: added.sourceId }, DoneSchema)).toEqual({
    done: false,
  });
});

it("lists the sources, changes how often one is checked, asks for a check, and takes only an address of the web", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const added = await manage(tenant, "add_source", {
    kind: "SITE",
    address: "https://example.test/avisos",
    language: "portuguese",
  }, SourceIdSchema);
  expect(await manage(tenant, "set_source_interval", { sourceId: added.sourceId, seconds: 3600 }, DoneSchema))
    .toEqual({ done: true });
  expect(await manage(tenant, "check_source_now", { sourceId: added.sourceId }, DoneSchema)).toEqual({
    done: true,
  });
  const listed = await manage(tenant, "list_sources", {}, SourcesSchema);
  expect(listed.sources).toMatchObject([{
    id: added.sourceId,
    kind: "SITE",
    checkIntervalSeconds: 3600,
    removed: false,
  }]);
  const age = Date.now() - Date.parse(listed.sources[0]?.createdAt ?? "");
  expect(Math.abs(age)).toBeLessThan(5 * 60_000);
  const client = await connect(tenant, "/mcp/platform");
  try
  {
    for (const address of [
      "ftp://example.test/x",
      "http://localhost/x",
      "http://127.0.0.1/x",
      "file:///etc/passwd",
    ])
    {
      const refused = await client.callTool({
        name: "add_source",
        arguments: { kind: "SITE", address, language: "simple" },
      });
      expect(refused.isError).toBe(true);
    }
  }
  finally
  {
    await client.close();
  }
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources).toHaveLength(1);
});

it("adds a file the person sent only from the one host, for the tenant the call names, and never shows its link", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const link = "https://files.example.test/knowledge-uploads/abc?signature=synthetic";
  const added = await manage(tenant, "add_upload", {
    url: link,
    name: "tabela de precos.pdf",
    contentType: "application/pdf",
    language: "portuguese",
  }, SourceIdSchema);
  const listed = await manage(tenant, "list_sources", {}, SourcesSchema);
  expect(listed.sources).toMatchObject([{
    id: added.sourceId,
    kind: "FILE",
    address: "tabela de precos.pdf",
  }]);
  expect(JSON.stringify(listed)).not.toContain("signature");
  const again = {
    url: link,
    name: "tabela de precos.pdf",
    contentType: "application/pdf",
    language: "portuguese",
  };
  const { sourceId } = added;
  expect(await manage(tenant, "add_upload", again, UploadSchema)).toEqual({ sourceId, added: false });
  const replacing = { ...again, replacesSourceId: sourceId };
  expect(await manage(tenant, "add_upload", replacing, UploadSchema)).toEqual({ sourceId, added: true });
  expect(await manage(`tenant-${randomUUID()}`, "add_upload", replacing, UploadSchema)).toEqual({
    sourceId,
    added: false,
  });
  expect((await manage(`tenant-${randomUUID()}`, "list_sources", {}, SourcesSchema)).sources).toEqual([]);
  // What was said in an audio, for a tenant of its own.
  expect(
    await manage(`tenant-${randomUUID()}`, "add_upload", {
      url: link,
      name: "Áudio do dono",
      contentType: "text/plain",
      language: "portuguese",
    }, UploadSchema),
  ).toMatchObject({ added: true });
  const client = await connect(tenant, "/mcp/platform");
  try
  {
    for (
      const refused of [
        { url: "https://other.example.test/x", name: "a.pdf", contentType: "application/pdf" },
        { url: "https://files.example.test.evil.test/x", name: "a.pdf", contentType: "application/pdf" },
        { url: link, name: "", contentType: "application/pdf" },
        { url: link, name: "a.exe", contentType: "application/x-msdownload" },
      ]
    )
    {
      const result = await client.callTool({
        name: "add_upload",
        arguments: { ...refused, language: "simple" },
      });
      expect(result.isError).toBe(true);
    }
  }
  finally
  {
    await client.close();
  }
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources).toHaveLength(1);
});

it("keeps the questions that no document answered, and the passages an answer quoted only when they are kept", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  await manage(tenant, "record_unanswered", { question: "Qual o horário do museu?" }, DoneSchema);
  expect((await manage(tenant, "list_unanswered", {}, UnansweredSchema)).questions).toMatchObject([
    { question: "Qual o horário do museu?" },
  ]);
  const note = await manage(tenant, "add_note", {
    text: "A feira acontece aos sábados.",
    language: "portuguese",
  }, SourceIdSchema);
  const key = (await search(tenant, "feira aos sábados")).passages[0]?.key ?? "";
  expect(key).not.toBe("");
  const used = await manage(tenant, "record_use", {
    turnRef: "turn-1",
    passages: [
      { key, version: 1 },
      { key, version: 7 },
      { key: `d_${randomUUID()}/note`, version: 1 },
      { key: "not a key", version: 1 },
    ],
  }, RecordedSchema);
  expect(used).toEqual({ recorded: 1 });
  expect(note.sourceId).toBeTruthy();
});

interface AuthorRow
{
  readonly saidById: string | null;
}

it("erases a person: their questions go, their notes keep answering with no author, and another person's stay as they were; asking again changes nothing", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const mine = await manage(tenant, "add_note", {
    text: "A mensalidade vence dia cinco.",
    language: "portuguese",
    saidById: "person-a",
  }, SourceIdSchema);
  await manage(tenant, "add_note", {
    text: "O ginásio abre às seis.",
    language: "portuguese",
    saidById: "person-b",
  }, SourceIdSchema);
  await manage(
    tenant,
    "correct_note",
    { sourceId: mine.sourceId, text: "A mensalidade vence dia dez." },
    DoneSchema,
  );
  await manage(
    tenant,
    "record_unanswered",
    { question: "Qual o preço do plano?", askedById: "person-a" },
    DoneSchema,
  );
  await manage(
    tenant,
    "record_unanswered",
    { question: "Tem aula de yoga?", askedById: "person-b" },
    DoneSchema,
  );
  await manage(tenant, "record_unanswered", { question: "Aceitam cartão?" }, DoneSchema);
  expect(await manage(tenant, "erase_person", { personId: "person-a" }, ErasedSchema)).toEqual({ erased: 2 });
  expect(
    (await manage(tenant, "list_unanswered", {}, UnansweredSchema)).questions.map((item) => item.question)
      .sort(),
  )
    .toEqual(["Aceitam cartão?", "Tem aula de yoga?"]);
  expect((await search(tenant, "mensalidade vence")).passages[0]?.text).toContain("dez");
  expect((await search(tenant, "ginásio abre")).passages).toHaveLength(1);
  const authors = await owner.query<AuthorRow>(
    `SELECT said_by_id AS "saidById" FROM source WHERE tenant_id = $1 ORDER BY said_by_id NULLS FIRST`,
    [tenant],
  );
  expect(authors.rows.map((row) => row.saidById)).toEqual([null, "person-b"]);
  expect(await manage(tenant, "erase_person", { personId: "person-a" }, ErasedSchema)).toEqual({ erased: 0 });
});

it("offers the erasure of an agent and of a source, and refuses a call that names no customer", async () =>
{
  // The first agent of a migrated tenant has the id of the tenant itself.
  const customer = `tenant-${randomUUID()}`;
  const note = await manage(customer, "add_note", {
    text: "A biblioteca fecha aos domingos.",
    language: "portuguese",
    saidById: "person-1",
  }, SourceIdSchema);
  expect(note.sourceId).toBeDefined();
  const platform = await connect(customer, "/mcp/platform");
  try
  {
    const names = (await platform.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("erase_agent");
    expect(names).toContain("erase_source");
  }
  finally
  {
    await platform.close();
  }
  // A call of the earlier kind carries the agent's id as its tenant header: refused, so it can never erase by it.
  const earlier = await fetch(new URL("/mcp/platform", url), {
    method: "POST",
    headers: {
      authorization: "Bearer access-of-app",
      "x-jarvix-tenant": customer,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(earlier.status).toBe(400);
  const stillThere = await manage(customer, "erase_tenant", {}, ErasedSchema);
  expect(stillThere.erased).toBeGreaterThan(0);
});

it("erases a tenant with everything it holds, leaves the other tenant as it was, and asking again changes nothing", async () =>
{
  const gone = `tenant-${randomUUID()}`;
  const kept = `tenant-${randomUUID()}`;
  for (const tenant of [gone, kept])
  {
    const note = await manage(tenant, "add_note", {
      text: "A biblioteca fecha aos domingos.",
      language: "portuguese",
      saidById: "person-1",
    }, SourceIdSchema);
    await manage(tenant, "correct_note", {
      sourceId: note.sourceId,
      text: "A biblioteca fecha aos domingos e feriados.",
    }, DoneSchema);
    await manage(tenant, "add_source", {
      kind: "SITE",
      address: "https://example.test/biblioteca",
      language: "portuguese",
    }, SourceIdSchema);
    await manage(tenant, "record_unanswered", { question: "A biblioteca empresta jogos?" }, DoneSchema);
    const key = (await search(tenant, "biblioteca fecha")).passages[0]?.key ?? "";
    await manage(
      tenant,
      "record_use",
      { turnRef: "turn-1", passages: [{ key, version: 2 }] },
      RecordedSchema,
    );
    // An original and a problem, as the reading of a source will leave them.
    await owner.query(
      `INSERT INTO document_original (version_id, platform_id, tenant_id, content_type, content)
       SELECT v.id, v.platform_id, v.tenant_id, 'text/plain', 'x'::bytea FROM document_version v WHERE v.tenant_id = $1 AND v.number = 1`,
      [tenant],
    );
    await owner.query(
      `INSERT INTO source_problem (platform_id, tenant_id, source_id, address, reason)
       SELECT platform_id, tenant_id, id, address, 'unreadable' FROM source WHERE tenant_id = $1 AND kind = 'SITE'`,
      [tenant],
    );
  }
  const before = await rowsOf(kept);
  expect(before).toBeGreaterThan(8);
  expect((await manage(gone, "erase_tenant", {}, ErasedSchema)).erased).toBeGreaterThan(0);
  expect(await rowsOf(gone)).toBe(0);
  expect(await rowsOf(kept)).toBe(before);
  expect((await search(kept, "biblioteca fecha")).passages).toHaveLength(1);
  expect(await manage(gone, "erase_tenant", {}, ErasedSchema)).toEqual({ erased: 0 });
  expect(await rowsOf(kept)).toBe(before);
});

it("filters by the tenant in its own statements, so erasing as the owner, whom row level security does not bind, still erases one tenant", async () =>
{
  const gone = `tenant-${randomUUID()}`;
  const kept = `tenant-${randomUUID()}`;
  for (const tenant of [gone, kept])
  {
    await manage(tenant, "add_note", {
      text: "O pátio abre às oito.",
      language: "portuguese",
      saidById: "person-1",
    }, SourceIdSchema);
    await manage(
      tenant,
      "record_unanswered",
      { question: "O pátio abre domingo?", askedById: "person-1" },
      DoneSchema,
    );
  }
  const bypassing = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("knowledge_owner") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  try
  {
    const asOwner = new PostgreSqlKnowledge(bypassing);
    const scope = { platformId, tenantId: gone };
    expect(await asOwner.erasePerson(scope, "person-1")).toBe(2);
    expect(await asOwner.eraseTenant(scope)).toBe(1);
  }
  finally
  {
    await bypassing.destroy();
  }
  expect(await rowsOf(gone)).toBe(0);
  expect(await rowsOf(kept)).toBeGreaterThan(0);
  expect((await search(kept, "pátio abre")).passages).toHaveLength(1);
});

it("tells Runtime that the passages of search and read can be quoted", async () =>
{
  const client = await connect(`tenant-${randomUUID()}`, "/mcp");
  try
  {
    const tools = (await client.listTools()).tools;
    for (const name of ["search", "read", "read_document"])
    {
      expect(tools.find((tool) => tool.name === name)?._meta).toEqual({ "jarvix/givesPassages": true });
    }
  }
  finally
  {
    await client.close();
  }
});

it("keeps one row for an answer that tells the same passage and version again, and still counts it as kept", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  await manage(
    tenant,
    "add_note",
    { text: "A piscina abre às sete.", language: "portuguese" },
    SourceIdSchema,
  );
  const key = (await search(tenant, "piscina abre")).passages[0]?.key ?? "";
  const told = { turnRef: "message-1", passages: [{ key, version: 1 }, { key, version: 1 }] };
  expect(await manage(tenant, "record_use", told, RecordedSchema)).toEqual({ recorded: 2 });
  expect(await manage(tenant, "record_use", told, RecordedSchema)).toEqual({ recorded: 2 });
  await manage(tenant, "record_use", { ...told, turnRef: "message-2" }, RecordedSchema);
  const rows = await owner.query<CountRow>(
    "SELECT count(*)::int AS count FROM answer_use WHERE tenant_id = $1",
    [tenant],
  );
  expect(rows.rows[0]?.count).toBe(2);
});

it("keeps a question once for the message that asked it, with its kind, and the two passages of a disagreement", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const first = { key: `d_${randomUUID()}/note`, version: 1 };
  const second = { key: `d_${randomUUID()}/note`, version: 3 };
  const lost = { question: "Aceitam cartão?", messageId: "message-1", askedById: "person-a" };
  await manage(tenant, "record_unanswered", lost, DoneSchema);
  await manage(tenant, "record_unanswered", lost, DoneSchema);
  const disagreement = {
    question: "Qual o preço do plano?",
    messageId: "message-2",
    kind: "DISAGREEMENT",
    passages: [first, second],
  };
  await manage(tenant, "record_unanswered", disagreement, DoneSchema);
  await manage(tenant, "record_unanswered", disagreement, DoneSchema);
  await manage(tenant, "record_unanswered", { question: "Sem mensagem" }, DoneSchema);
  await manage(tenant, "record_unanswered", { question: "Sem mensagem" }, DoneSchema);
  const listed = (await manage(tenant, "list_unanswered", {}, UnansweredSchema)).questions;
  expect(listed).toHaveLength(4);
  expect(listed.find((item) => item.question === "Qual o preço do plano?")).toMatchObject({
    kind: "DISAGREEMENT",
    disagreeing: [first, second],
  });
  expect(listed.find((item) => item.question === "Aceitam cartão?")).toMatchObject({
    kind: "NOT_FOUND",
    disagreeing: [],
  });
  const another = `tenant-${randomUUID()}`;
  await manage(another, "record_unanswered", lost, DoneSchema);
  expect((await manage(another, "list_unanswered", {}, UnansweredSchema)).questions).toHaveLength(1);
});

it("refuses a disagreement without exactly two passages, and two passages for any other kind", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const passage = { key: `d_${randomUUID()}/note`, version: 1 };
  const client = await connect(tenant, "/mcp/platform");
  try
  {
    for (
      const bad of [
        { question: "a?", kind: "DISAGREEMENT" },
        { question: "a?", kind: "DISAGREEMENT", passages: [passage] },
        { question: "a?", kind: "DISAGREEMENT", passages: [passage, passage, passage] },
        { question: "a?", passages: [passage, passage] },
        { question: "a?", kind: "NOT_FOUND", passages: [passage, passage] },
        { question: "a?", kind: "OTHER" },
      ]
    )
    {
      expect((await client.callTool({ name: "record_unanswered", arguments: bad })).isError).toBe(true);
    }
  }
  finally
  {
    await client.close();
  }
  expect((await manage(tenant, "list_unanswered", {}, UnansweredSchema)).questions).toEqual([]);
});

it("gives a note's passage who said it and when, a correction moves the time, an erased person leaves it with no author, and a page has neither", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const note = await manage(tenant, "add_note", {
    text: "A mensalidade vence dia cinco.",
    language: "portuguese",
    saidById: "person-a",
  }, SourceIdSchema);
  const said = (await search(tenant, "mensalidade vence")).passages[0];
  expect(said?.saidBy).toBe("person-a");
  expect(Number.isNaN(Date.parse(said?.saidAt ?? ""))).toBe(false);
  await manage(
    tenant,
    "correct_note",
    { sourceId: note.sourceId, text: "A mensalidade vence dia dez." },
    DoneSchema,
  );
  const corrected = (await search(tenant, "mensalidade vence")).passages[0];
  expect(corrected?.version).toBe(2);
  expect(corrected?.saidBy).toBe("person-a");
  expect(Date.parse(corrected?.saidAt ?? "")).toBeGreaterThan(Date.parse(said?.saidAt ?? ""));
  await manage(tenant, "erase_person", { personId: "person-a" }, ErasedSchema);
  const erased = (await search(tenant, "mensalidade vence")).passages[0];
  expect(erased?.saidBy).toBeNull();
  expect(erased?.saidAt).toBe(corrected?.saidAt);
  const client = await connect(tenant, "/mcp");
  try
  {
    const read = await client.callTool({ name: "read", arguments: { key: corrected?.key ?? "" } });
    expect(read.structuredContent).toMatchObject({ passage: { saidBy: null, saidAt: corrected?.saidAt } });
  }
  finally
  {
    await client.close();
  }
});

it("erases the question with its message when its person is erased, so the message can be told again, and erases them with the tenant", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const told = { question: "Tem estacionamento?", messageId: "message-9", askedById: "person-a" };
  await manage(tenant, "record_unanswered", told, DoneSchema);
  expect(await manage(tenant, "erase_person", { personId: "person-a" }, ErasedSchema)).toEqual({ erased: 1 });
  const gone = await owner.query<CountRow>(
    "SELECT count(*)::int AS count FROM unanswered_question WHERE tenant_id = $1 AND message_id = 'message-9'",
    [tenant],
  );
  expect(gone.rows[0]?.count).toBe(0);
  await manage(tenant, "record_unanswered", told, DoneSchema);
  expect(await manage(tenant, "erase_tenant", {}, ErasedSchema)).toEqual({ erased: 1 });
  expect(await rowsOf(tenant)).toBe(0);
});

/** A page with two prices, saved as a check saves it. */
async function savePrices(
  store: PostgreSqlKnowledge,
  scope: KnowledgeScope,
  sourceId: string,
  cut: string | null,
): Promise<string>
{
  const passage = { parentPath: null, scanned: false };
  const { documentId } = await store.saveVersion(scope, {
    sourceId,
    address: "https://salao.test/precos",
    title: "Preços",
    textHash: `precos ${String(cut)}`,
    scanned: false,
    passages: [
      ...cut === null
        ? []
        : [{
          ...passage,
          path: "corte",
          heading: "Corte",
          text: `O corte custa ${cut} e dura uma hora.`,
          page: 2,
        }],
      { ...passage, path: "barba", heading: "Barba", text: "A barba custa trinta reais." },
    ],
  });
  return `d_${documentId}/corte`;
}

function keysOf(passages: readonly PassageHit[]): readonly string[]
{
  return passages.map((passage) => passage.key);
}

it("gives the owner's note right before the passage it corrects, and says how that passage is now", async () =>
{
  const scope = { platformId, tenantId: `tenant-${randomUUID()}` };
  const store = new PostgreSqlKnowledge(database);
  const site = await store.addSource(scope, {
    kind: "SITE",
    address: "https://salao.test/",
    language: "portuguese",
  });
  const cut = await savePrices(store, scope, site, "cinquenta reais");
  // None of the words of the question are in the note.
  const noteId = await store.addNote(scope, {
    text: "Agora são sessenta.",
    language: "portuguese",
    replaces: { key: cut, version: 1 },
  });
  const said = async (): Promise<SourceSummary | undefined> =>
    (await store.listSources(scope)).find((source) => source.id === noteId);
  const [note, corrected, ...others] = await store.search(scope, "quanto custa o corte", 5);
  expect(note).toMatchObject({
    text: "Agora são sessenta.",
    page: null,
    replaces: { key: cut, version: 1, state: "SAME" },
    correctedBy: [],
  });
  expect(corrected).toMatchObject({
    key: cut,
    page: 2,
    replaces: null,
    correctedBy: [{ sourceId: noteId, key: note?.key }],
  });
  expect(others.every((passage) => passage.correctedBy.length === 0)).toBe(true);
  // The limit is of what was found: the note comes beyond it.
  expect(keysOf(await store.search(scope, "quanto custa o corte", 1))).toEqual([note?.key, cut]);
  expect(await store.read(scope, cut)).toMatchObject({
    correctedBy: [{ sourceId: noteId, key: note?.key }],
    corrections: [{ key: note?.key, text: "Agora são sessenta." }],
  });
  const document = await store.readDocument(scope, cut, null);
  expect(document?.passages.map((passage) => [passage.key, passage.page, passage.correctedBy.length]))
    .toEqual([
      [cut, 2, 1],
      [cut.replace("/corte", "/barba"), null, 0],
    ]);
  expect(await said()).toMatchObject({
    text: "Agora são sessenta.",
    hasText: true,
    waits: false,
    replaces: { key: cut, version: 1, state: "SAME" },
  });

  // Another passage of the page changed, and then the one that was corrected: the note goes on, and says so.
  await savePrices(store, scope, site, "setenta reais");
  expect((await said())?.replaces).toEqual({ key: cut, version: 1, state: "CHANGED" });
  expect(keysOf(await store.search(scope, "quanto custa o corte", 5)).slice(0, 2)).toEqual([note?.key, cut]);
  // The same text about the version in force makes no new version of the note.
  expect(await store.correctNote(scope, noteId, "Agora são sessenta.", { key: cut, version: 2 })).toBe(true);
  expect((await said())?.replaces).toEqual({ key: cut, version: 2, state: "SAME" });
  expect((await store.search(scope, "sessenta", 5))[0]).toMatchObject({ version: 1 });
  // A new text with nothing said of the passage corrects the same one.
  expect(await store.correctNote(scope, noteId, "Agora são oitenta.")).toBe(true);
  expect(await said()).toMatchObject({
    text: "Agora são oitenta.",
    replaces: { key: cut, version: 2, state: "SAME" },
  });

  await savePrices(store, scope, site, null);
  expect((await said())?.replaces?.state).toBe("GONE");
  expect(await store.read(scope, cut)).toBeNull();
  await savePrices(store, scope, site, "setenta reais");
  expect((await said())?.replaces?.state).toBe("SAME");
  expect(await store.removeSource(scope, site)).toBe(true);
  expect(await said()).toMatchObject({ removed: false, hasText: true, replaces: { state: "GONE" } });
});

it("takes several notes for a passage, gives each one once, and gives the passage alone when they are removed", async () =>
{
  const scope = { platformId, tenantId: `tenant-${randomUUID()}` };
  const store = new PostgreSqlKnowledge(database);
  const site = await store.addSource(scope, {
    kind: "SITE",
    address: "https://salao.test/",
    language: "portuguese",
  });
  const cut = await savePrices(store, scope, site, "cinquenta reais");
  await savePrices(store, scope, site, "setenta reais");
  const replaces = { key: cut, version: 1 };
  // The version the owner read is closed by now, and its text is not the one that answers.
  const price = await store.addNote(scope, {
    text: "O corte custa sessenta reais.",
    language: "portuguese",
    replaces,
  });
  const time = await store.addNote(scope, {
    text: "O corte dura quarenta minutos.",
    language: "portuguese",
    replaces,
  });
  const found = await store.search(scope, "quanto custa o corte", 5);
  const at = found.findIndex((passage) => passage.key === cut);
  expect(new Set(keysOf(found)).size).toBe(found.length);
  expect(found.slice(at - 2, at).map((passage) => passage.text)).toEqual([
    "O corte custa sessenta reais.",
    "O corte dura quarenta minutos.",
  ]);
  expect(found[at]?.correctedBy.map((note) => note.sourceId)).toEqual([price, time]);
  expect(found[at - 1]?.replaces).toEqual({ ...replaces, state: "CHANGED" });
  await store.removeSource(scope, price);
  await store.removeSource(scope, time);
  const alone = await store.search(scope, "quanto custa o corte", 5);
  expect(alone[0]).toMatchObject({ key: cut, correctedBy: [] });
  expect((await store.listSources(scope)).find((source) => source.id === price)).toMatchObject({
    removed: true,
    hasText: false,
    text: null,
    replaces: null,
  });
});

it("refuses a note about a passage that was never there, of another tenant, or that is itself", async () =>
{
  const scope = { platformId, tenantId: `tenant-${randomUUID()}` };
  const other = { platformId, tenantId: `tenant-${randomUUID()}` };
  const store = new PostgreSqlKnowledge(database);
  const site = await store.addSource(other, {
    kind: "SITE",
    address: "https://salao.test/",
    language: "portuguese",
  });
  const theirs = await savePrices(store, other, site, "cinquenta reais");
  const mine = await store.addNote(scope, { text: "O salão fecha às segundas.", language: "portuguese" });
  const [own] = await store.search(scope, "segundas", 1);
  const note = { text: "Agora são sessenta.", language: "portuguese" } as const;
  for (
    const replaces of [
      { key: theirs, version: 1 },
      { key: `d_${randomUUID()}/corte`, version: 1 },
      { key: "corte", version: 1 },
    ]
  )
  {
    await expect(store.addNote(scope, { ...note, replaces })).rejects.toThrow(PassageNotInVersionError);
  }
  for (const replaces of [{ key: theirs, version: 2 }, { key: `${theirs}s`, version: 1 }])
  {
    await expect(store.addNote(other, { ...note, replaces })).rejects.toThrow(PassageNotInVersionError);
  }
  await expect(store.correctNote(scope, mine, note.text, { key: own?.key ?? "", version: 1 })).rejects
    .toThrow(
      PassageNotInVersionError,
    );
  // Refused whole: the note says what it said, and no other was kept.
  expect(await store.listSources(scope)).toMatchObject([{
    id: mine,
    text: "O salão fecha às segundas.",
    replaces: null,
  }]);
});

it("takes the passage a note corrects through the tools, and gives it back in each of them", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const text = { language: "portuguese", text: "A entrega leva três dias." };
  await manage(tenant, "add_note", text, SourceIdSchema);
  const wrong = (await search(tenant, "entrega")).passages[0];
  const replaces = { key: wrong?.key ?? "", version: 1 };
  const note = await manage(tenant, "add_note", { ...text, text: "Leva dois.", replaces }, SourceIdSchema);
  expect((await search(tenant, "entrega")).passages).toMatchObject([
    { text: "Leva dois.", replaces: { ...replaces, state: "SAME" } },
    { key: replaces.key, correctedBy: [{ sourceId: note.sourceId }] },
  ]);
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources[1]).toMatchObject({
    id: note.sourceId,
    text: "Leva dois.",
    replaces: { ...replaces, state: "SAME" },
    waits: false,
    hasText: true,
  });
  const client = await connect(tenant, "/mcp");
  try
  {
    const read = await client.callTool({ name: "read", arguments: { key: replaces.key } });
    expect(read.structuredContent).toMatchObject({
      passage: { correctedBy: [{ sourceId: note.sourceId }] },
      corrections: [{ text: "Leva dois." }],
    });
  }
  finally
  {
    await client.close();
  }
  await expect(
    manage(tenant, "add_note", { ...text, replaces: { ...replaces, version: 9 } }, SourceIdSchema),
  ).rejects.toThrow("The passage to correct is not in that version");
});

interface UntouchedRow
{
  readonly lastError: string | null;
  readonly removed: number;
  readonly problems: number;
}

interface DueRow
{
  readonly next: Date;
}

interface OwnerCheckRow
{
  readonly tenantId: string;
  readonly count: number;
}

it("keeps two tenants apart in the statements of the answer and of the check, as the owner, whom row level security does not bind", async () =>
{
  const first = { platformId, tenantId: `tenant-${randomUUID()}` };
  const second = { platformId, tenantId: `tenant-${randomUUID()}` };
  const bypassing = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("knowledge_owner") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  try
  {
    const asOwner = new PostgreSqlKnowledge(bypassing);
    const sites = new Map<string, string>();
    for (const scope of [first, second])
    {
      await asOwner.addNote(scope, { text: "A feira abre aos sábados.", language: "portuguese" });
      sites.set(
        scope.tenantId,
        await asOwner.addSource(scope, {
          kind: "SITE",
          address: "https://exemplo.test/",
          language: "portuguese",
          checkIntervalSeconds: 3600,
        }),
      );
      await asOwner.saveVersion(scope, {
        sourceId: sites.get(scope.tenantId) ?? "",
        address: "https://exemplo.test/horarios",
        title: "Horários",
        textHash: "hash-1",
        scanned: false,
        passages: [{
          path: "p-1",
          parentPath: null,
          heading: null,
          text: "Abrimos de terça a domingo.",
          scanned: false,
        }],
      });
    }
    const firstSite = sites.get(first.tenantId) ?? "";
    const secondSite = sites.get(second.tenantId) ?? "";
    // The same message and the same turn told by two tenants: each keeps its own, and a repeat in one changes only it.
    const key = (await asOwner.search(first, "feira abre sábados", 5))[0]?.key ?? "";
    expect(key).not.toBe("");
    for (const scope of [first, first, second])
    {
      await asOwner.recordUnanswered(scope, {
        question: "Abre domingo?",
        messageId: "message-1",
        kind: "NOT_FOUND",
      });
    }
    await asOwner.recordUnanswered(first, {
      question: "Qual vale?",
      messageId: "message-2",
      kind: "DISAGREEMENT",
      disagreeing: [{ key, version: 1 }, { key, version: 1 }],
    });
    expect(await asOwner.recordUse(first, "message-1", [{ key, version: 1 }])).toBe(1);
    expect(await asOwner.recordUse(first, "message-1", [{ key, version: 1 }])).toBe(1);
    const counts = async (table: string): Promise<Map<string, number>> =>
    {
      const rows = await owner.query<OwnerCheckRow>(
        `SELECT tenant_id AS "tenantId", count(*)::int AS count FROM ${table} WHERE tenant_id = ANY($1) GROUP BY tenant_id`,
        [[first.tenantId, second.tenantId]],
      );
      return new Map(rows.rows.map((row) => [row.tenantId, row.count]));
    };
    expect(await counts("unanswered_question")).toEqual(
      new Map([[first.tenantId, 2], [second.tenantId, 1]]),
    );
    expect(await counts("answer_use")).toEqual(new Map([[first.tenantId, 1]]));
    // A source of the other tenant, named in this tenant's scope, is not touched by any statement of the check.
    // The composite foreign key of the problem refuses a source of another tenant, even for the owner.
    await expect(asOwner.recordProblem(first, secondSite, "https://exemplo.test/horarios", "falhou")).rejects
      .toThrow(/source_problem_source_fkey/u);
    await asOwner.resolveProblem(first, secondSite, "https://exemplo.test/horarios");
    expect(await asOwner.removeUnseen(first, secondSite, [], "https://exemplo.test#footer")).toBe(0);
    const lease = await owner.query<DueRow>(
      `SELECT next_check_at AS next FROM source WHERE id = $1`,
      [secondSite],
    );
    const heldUntil = lease.rows[0]?.next ?? new Date(0);
    await asOwner.finishCheck(first, secondSite, {
      heldUntil,
      at: new Date(),
      error: "falhou",
      dueInSeconds: 60,
    });
    const untouched = await owner.query<UntouchedRow>(
      `SELECT s.last_error AS "lastError",
              (SELECT count(*)::int FROM document d WHERE d.source_id = s.id AND d.removed_at IS NOT NULL) AS removed,
              (SELECT count(*)::int FROM source_problem p WHERE p.source_id = s.id) AS problems
         FROM source s WHERE s.id = $1`,
      [secondSite],
    );
    expect(untouched.rows[0]).toEqual({ lastError: null, removed: 0, problems: 0 });
    // The claim of one tenant leaves the other's due time alone.
    const before = await owner.query<DueRow>(
      "SELECT next_check_at AS next FROM source WHERE id = $1",
      [
        secondSite,
      ],
    );
    const claimed = await asOwner.claimDue(first, new Date(Date.now() + 1000), 5, 1800);
    expect(claimed.map((source) => source.id)).toEqual([firstSite]);
    const after = await owner.query<DueRow>(
      "SELECT next_check_at AS next FROM source WHERE id = $1",
      [
        secondSite,
      ],
    );
    expect(after.rows[0]?.next).toEqual(before.rows[0]?.next);
    // The person's erasure and the tenant's still reach only their own, with the new columns.
    expect(await asOwner.eraseTenant(first)).toBeGreaterThan(0);
    expect(await counts("unanswered_question")).toEqual(new Map([[second.tenantId, 1]]));
    expect(await counts("answer_use")).toEqual(new Map());
  }
  finally
  {
    await bypassing.destroy();
  }
});

const KeptPageSchema = z.strictObject({ versionId: z.uuid(), state: z.string(), changed: z.boolean() });
const WaitingPagesSchema = z.strictObject({
  pages: z.array(z.strictObject({
    versionId: z.uuid(),
    address: z.string(),
    title: z.string().nullable(),
    text: z.string(),
    readAt: z.iso.datetime(),
    confirmedText: z.string().nullable(),
  })),
});
const DecidedPagesSchema = z.strictObject({
  pages: z.array(z.strictObject({ versionId: z.uuid(), superseded: z.boolean() })),
});

it("keeps the pages of a site that the platform reads, and a person confirms or refuses them", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const siteId = randomUUID();
  const site = {
    kind: "SITE",
    address: "https://sistema.exemplo.test/",
    language: "portuguese",
    siteId,
    hasSignIn: true,
  };
  expect(await manage(tenant, "add_source", site, SourceIdSchema)).toEqual({ sourceId: siteId });
  expect(await manage(tenant, "add_source", site, SourceIdSchema)).toEqual({ sourceId: siteId });
  expect(await manage(tenant, "check_source_now", { sourceId: siteId }, DoneSchema)).toEqual({ done: false });

  const page = { siteId, url: "https://sistema.exemplo.test/notas?aluno=1", useNow: false };
  const says = (text: string): string => `<title>Notas</title><p>${text}</p>`;
  const first = await manage(
    tenant,
    "keep_site_page",
    { ...page, html: says("A prova vale dez.") },
    KeptPageSchema,
  );
  expect(first).toMatchObject({ state: "WAITS", changed: true });
  expect((await search(tenant, "prova")).passages).toEqual([]);
  expect(
    await manage(tenant, "decide_pages", {
      versionIds: [first.versionId],
      decision: "CONFIRMED",
      decidedBy: "person-a",
    }, DecidedPagesSchema),
  ).toEqual({ pages: [{ versionId: first.versionId, superseded: false }] });
  expect((await search(tenant, "prova")).passages).toMatchObject([{ text: "A prova vale dez." }]);

  const second = await manage(
    tenant,
    "keep_site_page",
    { ...page, html: says("A prova vale oito.") },
    KeptPageSchema,
  );
  expect(await manage(tenant, "list_waiting_pages", { siteId }, WaitingPagesSchema)).toMatchObject({
    pages: [{
      versionId: second.versionId,
      address: page.url,
      title: "Notas",
      text: "A prova vale oito.",
      confirmedText: "A prova vale dez.",
    }],
  });
  const refuse = {
    versionIds: [second.versionId, first.versionId],
    decision: "REFUSED",
    decidedBy: "person-a",
  };
  expect(await manage(tenant, "decide_pages", refuse, DecidedPagesSchema)).toEqual({
    pages: [
      { versionId: second.versionId, superseded: false },
      { versionId: first.versionId, superseded: true },
    ],
  });
  expect((await search(tenant, "prova")).passages).toMatchObject([{ text: "A prova vale dez." }]);
  expect(await manage(tenant, "list_waiting_pages", { siteId }, WaitingPagesSchema)).toEqual({ pages: [] });

  const allowed = { ...page, html: says("A prova vale nove."), useNow: true };
  await expect(manage(tenant, "keep_site_page", allowed, KeptPageSchema)).rejects.toThrow("digest");
  expect(
    await manage(tenant, "keep_site_page", { ...allowed, guidanceDigest: "c".repeat(64) }, KeptPageSchema),
  ).toMatchObject({ state: "ANSWERS" });
  await expect(
    manage(tenant, "keep_site_page", { ...page, siteId: randomUUID(), html: says("Nada.") }, KeptPageSchema),
  )
    .rejects.toThrow("There is no such site");
  const gone = { siteId, url: page.url };
  expect(await manage(tenant, "forget_site_page", gone, DoneSchema)).toEqual({ done: true });
  expect(await manage(tenant, "forget_site_page", gone, DoneSchema)).toEqual({ done: false });
  expect((await search(tenant, "prova")).passages).toEqual([]);
  // The site's id and its sign-in come together, for a site and with no interval.
  const { siteId: _, ...noId } = site;
  const { hasSignIn: __, ...noSignIn } = site;
  for (const wrong of [noId, noSignIn, { ...site, kind: "FILE" }, { ...site, checkIntervalSeconds: 60 }])
  {
    await expect(manage(tenant, "add_source", wrong, SourceIdSchema)).rejects.toThrow("come together");
  }
});
