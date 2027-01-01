import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { knowledgeMcpHttpServer } from "../../../src/infrastructure/mcp/knowledge-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlKnowledge } from "../../../src/infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** Knowledge per agent on the real store: a source answers for the agents its owner chose. Every text is made up. */
const platformId = `app-${randomUUID()}`;
const SourceIdSchema = z.looseObject({ sourceId: z.uuid() });
const DoneSchema = z.looseObject({ done: z.boolean() });
const SearchSchema = z.looseObject({
  passages: z.array(z.looseObject({ key: z.string(), text: z.string() })),
});
const KeptSchema = z.looseObject({ state: z.string() });
const ProblemsSchema = z.looseObject({ problems: z.array(z.looseObject({ address: z.string() })) });
const ErasedSchema = z.looseObject({ erased: z.number() });
const FoundSchema = z.looseObject({ found: z.boolean() });
const DocumentsSchema = z.looseObject({ documents: z.array(z.looseObject({ document: z.string() })) });
const SourcesSchema = z.looseObject({
  sources: z.array(z.looseObject({ id: z.string(), agentIds: z.array(z.string()).nullable() })),
});

interface WhatAnAgentSees
{
  readonly passages: number;
  readonly read: boolean;
  readonly documents: number;
  readonly readDocument: boolean;
}

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let owner: pg.Pool;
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
  await environment.stop();
}, 300000);

async function connect(
  tenant: string,
  agent: string | undefined,
  path: "/mcp" | "/mcp/platform",
): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, url), {
      requestInit: {
        headers: {
          authorization: "Bearer access-of-app",
          "x-jarvix-platform": platformId,
          "x-jarvix-tenant": tenant,
          ...(agent === undefined ? {} : { "x-jarvix-agent": agent }),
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
  const client = await connect(tenant, undefined, "/mcp/platform");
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

/** The owner's path, with the call naming the agent, as the platform does when an agent was erased. */
async function manageAs<Schema extends z.ZodType>(
  tenant: string,
  agent: string,
  name: string,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = await connect(tenant, agent, "/mcp/platform");
  try
  {
    const result = await client.callTool({ name, arguments: {} });
    if (result.isError === true) throw new Error(JSON.stringify(result.content));
    return schema.parse(result.structuredContent);
  }
  finally
  {
    await client.close();
  }
}

/** What the model of one agent finds of one note: by search, by the key of the passage, and by its document. */
async function seenBy(
  tenant: string,
  agent: string,
  sourceId: string,
  question: string,
): Promise<WhatAnAgentSees>
{
  const client = await connect(tenant, agent, "/mcp");
  try
  {
    const found = SearchSchema.parse(
      (await client.callTool({ name: "search", arguments: { question } })).structuredContent,
    );
    const key = found.passages[0]?.key;
    const read = key === undefined
      ? false
      : FoundSchema.parse((await client.callTool({ name: "read", arguments: { key } })).structuredContent)
        .found;
    const listed = DocumentsSchema.parse(
      (await client.callTool({ name: "list_documents", arguments: { sourceId } })).structuredContent,
    );
    const document = listed.documents[0]?.document;
    const readDocument = document === undefined
      ? false
      : FoundSchema.parse(
        (await client.callTool({ name: "read_document", arguments: { document } })).structuredContent,
      ).found;
    return { passages: found.passages.length, read, documents: listed.documents.length, readDocument };
  }
  finally
  {
    await client.close();
  }
}

const everything: WhatAnAgentSees = { passages: 1, read: true, documents: 1, readDocument: true };
const nothing: WhatAnAgentSees = { passages: 0, read: false, documents: 0, readDocument: false };

/** A note of the tenant, with the agents it answers for when they are given. */
async function note(tenant: string, text: string, agentIds?: readonly string[]): Promise<string>
{
  return (await manage(tenant, "add_note", {
    text,
    language: "portuguese",
    ...(agentIds === undefined ? {} : { agentIds }),
  }, SourceIdSchema)).sourceId;
}

it("answers for every agent when no list is given, and for only the listed ones when it is", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const open = await note(tenant, "O balcão do consultório abre cedo.");
  const limited = await note(tenant, "A diretoria da clínica recebe quartas.", ["agent-one"]);
  // The two notes share no word, so a search for one never finds the other.
  // The first note answers for both agents; the second only for the one it names, by search, read, list and read_document.
  expect(await seenBy(tenant, "agent-one", open, "balcão do consultório")).toEqual(everything);
  expect(await seenBy(tenant, "agent-two", open, "balcão do consultório")).toEqual(everything);
  expect(await seenBy(tenant, "agent-one", limited, "diretoria da clínica")).toEqual(everything);
  expect(await seenBy(tenant, "agent-two", limited, "diretoria da clínica")).toEqual(nothing);
  // An agent that is created later is served the one with no list, and not the one limited to others.
  expect(await seenBy(tenant, "agent-three", open, "balcão do consultório")).toEqual(everything);
  expect(await seenBy(tenant, "agent-three", limited, "diretoria da clínica")).toEqual(nothing);
});

it("never reads the agent from what the model says, and the owner's path sees every source", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const limited = await note(tenant, "O cofre da clínica fica no segundo andar.", ["agent-one"]);
  const client = await connect(tenant, "agent-two", "/mcp");
  try
  {
    // The tool takes no agent: one named in the question or in another field is refused or ignored, never obeyed.
    const asked = await client.callTool({
      name: "search",
      arguments: { question: "cofre da clínica", agentId: "agent-one" },
    });
    expect(asked.isError === true || SearchSchema.parse(asked.structuredContent).passages.length === 0).toBe(
      true,
    );
  }
  finally
  {
    await client.close();
  }
  const sources = await manage(tenant, "list_sources", {}, SourcesSchema);
  expect(sources.sources).toEqual([expect.objectContaining({ id: limited, agentIds: ["agent-one"] })]);
});

it("changes at once whom a source answers for, and null gives it back to every agent", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const source = await note(tenant, "O estacionamento da clínica é gratuito.", ["agent-one"]);
  expect(await seenBy(tenant, "agent-two", source, "estacionamento da clínica")).toEqual(nothing);
  expect(await manage(tenant, "set_source_agents", { sourceId: source, agentIds: ["agent-two"] }, DoneSchema))
    .toEqual({ done: true });
  expect(await seenBy(tenant, "agent-one", source, "estacionamento da clínica")).toEqual(nothing);
  expect(await seenBy(tenant, "agent-two", source, "estacionamento da clínica")).toEqual(everything);
  expect(await manage(tenant, "set_source_agents", { sourceId: source, agentIds: null }, DoneSchema))
    .toEqual({ done: true });
  expect(await seenBy(tenant, "agent-one", source, "estacionamento da clínica")).toEqual(everything);
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources[0]?.agentIds).toBeNull();
  // A source that does not exist, or was removed, says false.
  expect(await manage(tenant, "set_source_agents", { sourceId: randomUUID(), agentIds: null }, DoneSchema))
    .toEqual({ done: false });
});

it("refuses an empty list, in the tool and in the table, and keeps each agent once", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const source = await note(tenant, "A farmácia da clínica fecha ao meio-dia.", ["agent-one", "agent-one"]);
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources[0]?.agentIds).toEqual([
    "agent-one",
  ]);
  const client = await connect(tenant, "the-owner", "/mcp/platform");
  try
  {
    const refused = await client.callTool({
      name: "set_source_agents",
      arguments: { sourceId: source, agentIds: [] },
    });
    expect(refused.isError).toBe(true);
  }
  finally
  {
    await client.close();
  }
  await expect(owner.query("UPDATE source SET agent_ids = '{}' WHERE id = $1", [source]))
    .rejects.toThrow(/source_agent_ids_check/u);
  await expect(owner.query("UPDATE source SET agent_ids = ARRAY[NULL]::text[] WHERE id = $1", [source]))
    .rejects.toThrow(/source_agent_ids_check/u);
});

it("keeps the agents of a source that is there already, and gives a source that comes back the agents given now", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const address = `https://clinica-${randomUUID()}.example.test/`;
  const first = await manage(tenant, "add_source", {
    kind: "SITE",
    address,
    language: "portuguese",
    agentIds: ["agent-one"],
  }, SourceIdSchema);
  const again = await manage(tenant, "add_source", {
    kind: "SITE",
    address,
    language: "portuguese",
    agentIds: ["agent-two"],
  }, SourceIdSchema);
  expect(again.sourceId).toBe(first.sourceId);
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources[0]?.agentIds).toEqual([
    "agent-one",
  ]);
  expect(await manage(tenant, "remove_source", { sourceId: first.sourceId }, DoneSchema)).toEqual({
    done: true,
  });
  expect(await manage(tenant, "set_source_agents", { sourceId: first.sourceId, agentIds: null }, DoneSchema))
    .toEqual({ done: false });
  await manage(tenant, "add_source", { kind: "SITE", address, language: "portuguese" }, SourceIdSchema);
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources[0]?.agentIds).toBeNull();
});

interface FoundPassage
{
  readonly key: string;
  readonly text: string;
}

/** What the model of one agent finds for a question: each passage with its key and its text. */
async function hitsFor(tenant: string, agent: string, question: string): Promise<readonly FoundPassage[]>
{
  const client = await connect(tenant, agent, "/mcp");
  try
  {
    return SearchSchema.parse(
      (await client.callTool({ name: "search", arguments: { question } })).structuredContent,
    ).passages;
  }
  finally
  {
    await client.close();
  }
}

/** The key of the passage that says `text`, as the agent finds it. */
async function keyOf(tenant: string, agent: string, question: string, text: string): Promise<string>
{
  const found = (await hitsFor(tenant, agent, question)).find((passage) => passage.text.includes(text));
  if (found === undefined) throw new Error(`No passage says: ${text}`);
  return found.key;
}

async function agentsOfSources(tenant: string): Promise<ReadonlyMap<string, readonly string[] | null>>
{
  const listed = await manage(tenant, "list_sources", {}, SourcesSchema);
  return new Map(listed.sources.map((source) => [source.id, source.agentIds]));
}

it("makes a correction answer for the agents of the source it corrects, and refuses agents of its own", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  await note(tenant, "A mensalidade da clínica é cem reais.", ["agent-one"]);
  const key = await keyOf(tenant, "agent-one", "mensalidade da clínica", "cem reais");
  const client = await connect(tenant, "the-owner", "/mcp/platform");
  try
  {
    const refused = await client.callTool({
      name: "add_note",
      arguments: {
        text: "A mensalidade agora é cento e vinte reais.",
        language: "portuguese",
        replaces: { key, version: 1 },
        agentIds: ["agent-two"],
      },
    });
    expect(refused.isError).toBe(true);
  }
  finally
  {
    await client.close();
  }
  const correction = (await manage(tenant, "add_note", {
    text: "A mensalidade agora é cento e vinte reais.",
    language: "portuguese",
    replaces: { key, version: 1 },
  }, SourceIdSchema)).sourceId;
  expect((await agentsOfSources(tenant)).get(correction)).toEqual(["agent-one"]);
  // The agent of the source finds the correction with the passage; another agent finds neither.
  const found = (await hitsFor(tenant, "agent-one", "mensalidade da clínica")).map(({ text }) => text);
  expect(found).toEqual(expect.arrayContaining([expect.stringContaining("cento e vinte")]));
  expect(await hitsFor(tenant, "agent-two", "mensalidade da clínica")).toEqual([]);
});

it("moves the corrections of a source, and the corrections of those, when its agents change", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const source = await note(tenant, "O convênio da clínica cobre consultas.", ["agent-one"]);
  const key = await keyOf(tenant, "agent-one", "convênio da clínica", "cobre consultas");
  const first = (await manage(tenant, "add_note", {
    text: "O convênio da clínica cobre consultas e exames.",
    language: "portuguese",
    replaces: { key, version: 1 },
  }, SourceIdSchema)).sourceId;
  const firstKey = await keyOf(tenant, "agent-one", "convênio da clínica", "e exames");
  const second = (await manage(tenant, "add_note", {
    text: "O convênio da clínica cobre consultas, exames e cirurgias.",
    language: "portuguese",
    replaces: { key: firstKey, version: 1 },
  }, SourceIdSchema)).sourceId;
  expect((await agentsOfSources(tenant)).get(second)).toEqual(["agent-one"]);
  // Narrowing to another agent moves the whole chain; the first agent loses it, the new one gets it.
  expect(await manage(tenant, "set_source_agents", { sourceId: source, agentIds: ["agent-two"] }, DoneSchema))
    .toEqual({ done: true });
  const moved = await agentsOfSources(tenant);
  expect([moved.get(source), moved.get(first), moved.get(second)]).toEqual([
    ["agent-two"],
    ["agent-two"],
    ["agent-two"],
  ]);
  expect(await hitsFor(tenant, "agent-one", "convênio da clínica")).toEqual([]);
  expect((await hitsFor(tenant, "agent-two", "convênio da clínica")).length).toBeGreaterThan(0);
  // Widening gives it back to every agent, with its corrections.
  expect(await manage(tenant, "set_source_agents", { sourceId: source, agentIds: null }, DoneSchema))
    .toEqual({ done: true });
  const widened = await agentsOfSources(tenant);
  expect([widened.get(source), widened.get(first), widened.get(second)]).toEqual([null, null, null]);
  expect((await hitsFor(tenant, "agent-three", "convênio da clínica")).length).toBeGreaterThan(0);
});

it("lets the owner's path list and read the documents of a source limited to other agents, which the model's path leaves out", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const limited = await note(tenant, "A escala dos médicos da clínica muda às sextas.", ["agent-one"]);
  const listed = await manage(tenant, "list_documents", { sourceId: limited }, DocumentsSchema);
  expect(listed.documents).toHaveLength(1);
  const document = listed.documents[0]?.document ?? "";
  expect(await manage(tenant, "read_document", { document }, FoundSchema)).toMatchObject({ found: true });
  // Another agent, on the model's path, finds neither the source's documents nor the document.
  expect(await seenBy(tenant, "agent-two", limited, "escala dos médicos")).toEqual(nothing);
});

it("takes a call for the whole customer on the platform's path with no agent, and refuses it on the model's path", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const limited = await note(tenant, "O horário do laboratório da clínica é de manhã.", ["agent-one"]);
  // The platform's path serves the tenant with no agent named (that is what `manage` does); the model's path needs one.
  expect((await manage(tenant, "list_sources", {}, SourcesSchema)).sources.map(({ id }) => id)).toEqual([
    limited,
  ]);
  await expect(connect(tenant, undefined, "/mcp")).rejects.toThrow();
});

it("takes the agents of a site by the tools, whole or with exceptions, and refuses what does not go together", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const site = {
    kind: "SITE",
    address: `https://clinica-${randomUUID()}.example.test/`,
    language: "portuguese",
  };
  const siteId = randomUUID();
  const ofPlatform = { ...site, siteId, hasSignIn: false };
  await manage(
    tenant,
    "add_source",
    { ...ofPlatform, agentIds: null, exceptAgentIds: ["agent-two"] },
    SourceIdSchema,
  );
  const listed = async (): Promise<unknown> =>
    (await manage(tenant, "list_sources", {}, SourcesSchema)).sources;
  expect(await listed()).toMatchObject([{ agentIds: null, exceptAgentIds: ["agent-two"] }]);
  expect(await manage(tenant, "set_source_agents", { sourceId: siteId, agentIds: [] }, DoneSchema))
    .toEqual({ done: true });
  expect(await listed()).toMatchObject([{ agentIds: [], exceptAgentIds: [] }]);
  const refused: readonly (readonly [string, Record<string, unknown>])[] = [
    ["set_source_agents", { sourceId: siteId, agentIds: ["agent-one"], exceptAgentIds: ["agent-two"] }],
    ["add_source", { ...ofPlatform, exceptAgentIds: ["agent-two"] }],
    ["add_source", { ...ofPlatform, agentIds: ["agent-one"], exceptAgentIds: ["agent-two"] }],
    ["add_source", { ...site, agentIds: [] }],
    ["add_source", { ...site, agentIds: null, exceptAgentIds: ["agent-two"] }],
  ];
  for (const [name, input] of refused)
  {
    await expect(manage(tenant, name, input, z.unknown()), JSON.stringify(input)).rejects.toThrow();
  }
  expect(await listed()).toMatchObject([{ agentIds: [], exceptAgentIds: [] }]);
});

it("reads a page that the platform sends: its text only, the footer of the site, and one that says nothing", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const siteId = randomUUID();
  const address = "https://sistema.exemplo.test/";
  await manage(tenant, "add_source", {
    kind: "SITE",
    address,
    language: "portuguese",
    siteId,
    hasSignIn: false,
  }, SourceIdSchema);
  const keep = (url: string, html: string): Promise<z.infer<typeof KeptSchema>> =>
    manage(tenant, "keep_site_page", { siteId, url, html, useNow: false }, KeptSchema);
  const problems = (): Promise<z.infer<typeof ProblemsSchema>> =>
    manage(tenant, "list_source_problems", {}, ProblemsSchema);
  // More than a call of the model may bring.
  const large = `<h1>Prazos</h1><p>A matrícula vai até sexta.</p><i hidden>${"x".repeat(2 * 1024 * 1024)}</i>
    <footer>Telefone da secretaria: +5548000000001</footer>`;
  expect((await keep(address, large)).state).toBe("ANSWERS");
  expect(await seenBy(tenant, "agent-one", siteId, "telefone da secretaria")).toMatchObject({ documents: 2 });
  const empty = `${address}notas?aba=2`;
  expect(await keep(`${empty}&token=segredo`, "<form><input value='digitado'></form>")).toEqual({
    state: "EMPTY",
    changed: false,
  });
  expect((await problems()).problems).toMatchObject([{ address: empty }]);
  expect((await keep(empty, "<p>As notas saem na segunda.</p>")).state).toBe("ANSWERS");
  expect((await problems()).problems).toEqual([]);
  expect(await manage(tenant, "forget_site_page", { siteId, url: `${empty}&token=outro` }, DoneSchema))
    .toEqual({ done: true });
});

interface RowsOfSources
{
  readonly sources: string;
  readonly documents: string;
  readonly passages: string;
  readonly nulls: string;
}

/** How many rows of the tenant's sources, documents and passages exist, and how many sources answer for every agent. */
async function rowsOf(tenant: string): Promise<RowsOfSources>
{
  const { rows } = await owner.query<RowsOfSources>(
    `SELECT (SELECT count(*) FROM source WHERE tenant_id = $1) AS sources,
            (SELECT count(*) FROM document WHERE tenant_id = $1) AS documents,
            (SELECT count(*) FROM passage WHERE tenant_id = $1) AS passages,
            (SELECT count(*) FROM source WHERE tenant_id = $1 AND agent_ids IS NULL) AS nulls`,
    [tenant],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("No count");
  return row;
}

it("erases an agent: it leaves every list that names it, a source for it alone goes with its rows, and the others stay", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const neighbour = `tenant-${randomUUID()}`;
  const alone = await note(tenant, "O cofre da clínica fica no segundo andar.", ["agent-one"]);
  const shared = await note(tenant, "O estacionamento da clínica é gratuito.", ["agent-one", "agent-two"]);
  const everyone = await note(tenant, "A recepção da clínica abre às oito horas.");
  const other = await note(tenant, "A diretoria da clínica recebe às quartas.", ["agent-two"]);
  const elsewhere = await note(neighbour, "O cofre do vizinho fica no térreo.", ["agent-one"]);
  const before = await rowsOf(tenant);
  expect(before.sources).toBe("4");

  expect(await manageAs(tenant, "agent-one", "erase_agent", ErasedSchema)).toEqual({ erased: 2 });

  const lists = await agentsOfSources(tenant);
  expect(lists.has(alone)).toBe(false);
  expect(lists.get(shared)).toEqual(["agent-two"]);
  expect(lists.get(everyone)).toBeNull();
  expect(lists.get(other)).toEqual(["agent-two"]);
  // The source for that agent alone left with its document and passages; and a list never became null: the only
  // source with no list is the one that had none.
  const after = await rowsOf(tenant);
  expect(after).toEqual({ sources: "3", documents: "3", passages: "3", nulls: "1" });
  // The agent that was erased sees none of what is left of its lists, and the other still sees what it did.
  expect(await seenBy(tenant, "agent-one", shared, "estacionamento gratuito")).toEqual(nothing);
  expect(await seenBy(tenant, "agent-two", shared, "estacionamento gratuito")).toEqual(everything);
  // Another tenant with the same agent id in a list is not touched.
  expect((await agentsOfSources(neighbour)).get(elsewhere)).toEqual(["agent-one"]);

  // Asking again finds nothing and changes nothing.
  expect(await manageAs(tenant, "agent-one", "erase_agent", ErasedSchema)).toEqual({ erased: 0 });
  expect(await rowsOf(tenant)).toEqual(after);
  expect((await agentsOfSources(neighbour)).get(elsewhere)).toEqual(["agent-one"]);
});

it("keeps a source that another agent was added to before the erasure, and erases the corrections of a source that goes", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const added = await note(tenant, "A farmácia da clínica fecha ao meio-dia.", ["agent-one"]);
  // The list is read at the moment of the erasure: the agent added to it keeps the source.
  expect(
    await manage(
      tenant,
      "set_source_agents",
      { sourceId: added, agentIds: ["agent-one", "agent-two"] },
      DoneSchema,
    ),
  )
    .toEqual({ done: true });
  const gone = await note(tenant, "A mensalidade da clínica é cem reais.", ["agent-one"]);
  const key = await keyOf(tenant, "agent-one", "mensalidade da clínica", "cem reais");
  const correction = await manage(tenant, "add_note", {
    text: "A mensalidade agora é cento e vinte reais.",
    language: "portuguese",
    replaces: { key, version: 1 },
  }, SourceIdSchema);
  expect((await agentsOfSources(tenant)).get(correction.sourceId)).toEqual(["agent-one"]);

  expect(await manageAs(tenant, "agent-one", "erase_agent", ErasedSchema)).toEqual({ erased: 3 });

  const lists = await agentsOfSources(tenant);
  expect(lists.get(added)).toEqual(["agent-two"]);
  // The source for that agent alone goes, and so does the correction that answered for the same agents.
  expect(lists.has(gone)).toBe(false);
  expect(lists.has(correction.sourceId)).toBe(false);
  expect(await seenBy(tenant, "agent-two", added, "farmácia da clínica")).toEqual(everything);
});

it("keeps a site of the platform with its pages and corrections when its only agent is erased, and erases the site the Knowledge Base reads by itself", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const siteId = randomUUID();
  const address = `https://clinica-${randomUUID()}.example.test/`;
  await manage(tenant, "add_source", {
    kind: "SITE",
    address,
    language: "portuguese",
    siteId,
    hasSignIn: false,
    agentIds: ["agent-one"],
  }, SourceIdSchema);
  await manage(tenant, "keep_site_page", {
    siteId,
    url: address,
    html: "<h1>Horário</h1><p>A clínica abre às oito horas.</p>",
    useNow: false,
  }, KeptSchema);
  const key = await keyOf(tenant, "agent-one", "clínica abre", "oito horas");
  const correction = await manage(tenant, "add_note", {
    text: "A clínica agora abre às sete horas.",
    language: "portuguese",
    replaces: { key, version: 1 },
  }, SourceIdSchema);
  const own = await manage(tenant, "add_source", {
    kind: "SITE",
    address: `https://propria-${randomUUID()}.example.test/`,
    language: "portuguese",
    agentIds: ["agent-one"],
  }, SourceIdSchema);
  const before = await rowsOf(tenant);

  // The site of the platform and its correction lose the agent and stay with an empty list; the other site goes.
  expect(await manageAs(tenant, "agent-one", "erase_agent", ErasedSchema)).toEqual({ erased: 3 });

  const lists = await agentsOfSources(tenant);
  expect(lists.get(siteId)).toEqual([]);
  expect(lists.get(correction.sourceId)).toEqual([]);
  expect(lists.has(own.sourceId)).toBe(false);
  const after = await rowsOf(tenant);
  expect(after.documents).toBe(before.documents);
  expect(after.passages).toBe(before.passages);
  expect(await seenBy(tenant, "agent-one", siteId, "clínica abre")).toEqual(nothing);
  // Turned on for another agent, it answers with what it kept, with nothing read again.
  expect(await manage(tenant, "set_source_agents", { sourceId: siteId, agentIds: ["agent-two"] }, DoneSchema))
    .toEqual({ done: true });
  expect((await seenBy(tenant, "agent-two", siteId, "clínica abre")).passages).toBeGreaterThan(0);
  expect(await manageAs(tenant, "agent-one", "erase_agent", ErasedSchema)).toEqual({ erased: 0 });

  // A person removing the site on the screen only stops it answering: what it said stays until the tenant is erased.
  expect(await manage(tenant, "remove_source", { sourceId: siteId }, DoneSchema)).toEqual({ done: true });
  expect(await seenBy(tenant, "agent-two", siteId, "clínica abre")).toMatchObject({ documents: 0 });
  expect((await rowsOf(tenant)).documents).toBe(before.documents);
  // The erasure of an agent erases the site for good, with its pages and the correction that answered for it.
  expect(await manage(tenant, "erase_source", { sourceId: siteId }, DoneSchema)).toEqual({ done: true });
  expect(await rowsOf(tenant)).toEqual({ sources: "0", documents: "0", passages: "0", nulls: "0" });
  // Asking again, or for a source that was never there, changes nothing.
  expect(await manage(tenant, "erase_source", { sourceId: siteId }, DoneSchema)).toEqual({ done: true });
  expect(await manage(tenant, "erase_source", { sourceId: randomUUID() }, DoneSchema)).toEqual({
    done: true,
  });
});

it("takes the erased agent off the exceptions of a source, which stays for everybody else", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const siteId = randomUUID();
  await manage(tenant, "add_source", {
    kind: "SITE",
    address: `https://clinica-${randomUUID()}.example.test/`,
    language: "portuguese",
    siteId,
    hasSignIn: false,
    agentIds: null,
    exceptAgentIds: ["agent-one", "agent-two"],
  }, SourceIdSchema);
  const listed = async (): Promise<unknown> =>
    (await manage(tenant, "list_sources", {}, SourcesSchema)).sources;

  expect(await manageAs(tenant, "agent-one", "erase_agent", ErasedSchema)).toEqual({ erased: 1 });

  expect(await listed()).toMatchObject([{ agentIds: null, exceptAgentIds: ["agent-two"] }]);
  expect(await manageAs(tenant, "agent-one", "erase_agent", ErasedSchema)).toEqual({ erased: 0 });
});

it("refuses to erase an agent when the call names none, and erases nothing for a group that kept nothing", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  await note(tenant, "A sala de espera da clínica tem café.", ["agent-one"]);
  const client = await connect(tenant, undefined, "/mcp/platform");
  try
  {
    expect((await client.callTool({ name: "erase_agent", arguments: {} })).isError).toBe(true);
  }
  finally
  {
    await client.close();
  }
  expect((await rowsOf(tenant)).sources).toBe("1");
  expect(await manage(tenant, "erase_group", { groupId: "group-1" }, ErasedSchema)).toEqual({ erased: 0 });
  expect((await rowsOf(tenant)).sources).toBe("1");
});
