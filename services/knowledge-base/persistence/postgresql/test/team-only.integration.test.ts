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

/** A source for the team only, on the real store: only a call that says the team asks finds it. Every text is made up. */
const platformId = `app-${randomUUID()}`;
const runtimeId = `runtime-${randomUUID()}`;
const SourceIdSchema = z.looseObject({ sourceId: z.uuid() });
const DoneSchema = z.looseObject({ done: z.boolean() });
const SearchSchema = z.looseObject({
  passages: z.array(z.looseObject({ key: z.string(), text: z.string() })),
});
const FoundSchema = z.looseObject({ found: z.boolean() });
const DocumentsSchema = z.looseObject({ documents: z.array(z.looseObject({ document: z.string() })) });
const AnythingSchema = z.looseObject({});
const SourcesSchema = z.looseObject({
  sources: z.array(z.looseObject({ id: z.string(), teamOnly: z.boolean(), removed: z.boolean() })),
});

/** Who calls and what it says about who asks: the Runtime is trusted, and the app is not. */
type Caller = "RUNTIME_TEAM" | "RUNTIME_CUSTOMER" | "RUNTIME_SILENT" | "APP_SAYING_TEAM";

interface WhatAnAskerSees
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
  owner = new pg.Pool({ connectionString: environment.connectionUrl("knowledge_owner") });
  const server = knowledgeMcpHttpServer({
    verify,
    trustedClients: new Set([runtimeId]),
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

function headersOf(tenant: string, agent: string | undefined, caller: Caller): Record<string, string>
{
  const runtime = caller.startsWith("RUNTIME");
  return {
    authorization: `Bearer ${runtime ? "access-of-runtime" : "access-of-app"}`,
    "x-jarvix-platform": platformId,
    "x-jarvix-tenant": tenant,
    ...(agent === undefined ? {} : { "x-jarvix-agent": agent }),
    ...(caller === "RUNTIME_TEAM" || caller === "APP_SAYING_TEAM" ? { "x-jarvix-asker": "TEAM" } : {}),
    ...(caller === "RUNTIME_CUSTOMER" ? { "x-jarvix-asker": "CUSTOMER" } : {}),
  };
}

async function connect(
  tenant: string,
  agent: string | undefined,
  path: "/mcp" | "/mcp/platform",
  caller: Caller,
): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, url), {
      requestInit: { headers: headersOf(tenant, agent, caller) },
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
  const client = await connect(tenant, undefined, "/mcp/platform", "RUNTIME_SILENT");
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

/** What the model of one agent finds of one source, by search, by the key of the passage, and by its documents. */
async function seenBy(
  tenant: string,
  caller: Caller,
  sourceId: string,
  question: string,
): Promise<WhatAnAskerSees>
{
  const client = await connect(tenant, "agent-one", "/mcp", caller);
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

const everything: WhatAnAskerSees = { passages: 1, read: true, documents: 1, readDocument: true };
const nothing: WhatAnAskerSees = { passages: 0, read: false, documents: 0, readDocument: false };

/** A site of the platform for the team only, with one page that answers at once. */
async function teamSite(tenant: string, text: string, teamOnly: boolean): Promise<string>
{
  const siteId = randomUUID();
  await manage(tenant, "add_source", {
    kind: "SITE",
    address: `https://${randomUUID()}.exemplo.test/`,
    language: "portuguese",
    siteId,
    hasSignIn: false,
    teamOnly,
  }, SourceIdSchema);
  await manage(tenant, "keep_site_page", {
    siteId,
    url: `https://${randomUUID()}.exemplo.test/pagina`,
    html: `<title>Escala</title><p>${text}</p>`,
    useNow: false,
  }, AnythingSchema);
  return siteId;
}

async function teamOnlyOf(tenant: string, sourceId: string): Promise<boolean | undefined>
{
  return (await manage(tenant, "list_sources", {}, SourcesSchema)).sources.find(({ id }) => id === sourceId)
    ?.teamOnly;
}

it("finds a source for the team only when the Runtime says the team asks, and for nobody else", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const site = await teamSite(tenant, "A escala dos plantões da diretoria muda às sextas.", true);
  const question = "escala dos plantões";
  expect(await teamOnlyOf(tenant, site)).toBe(true);
  expect(await seenBy(tenant, "RUNTIME_TEAM", site, question)).toEqual(everything);
  // A customer, a call that says nothing, and a call that is not the Runtime's even when it says the team: none finds it,
  // and none is refused.
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", site, question)).toEqual(nothing);
  expect(await seenBy(tenant, "RUNTIME_SILENT", site, question)).toEqual(nothing);
  expect(await seenBy(tenant, "APP_SAYING_TEAM", site, question)).toEqual(nothing);
});

it("leaves a source for everybody as it is, whoever asks", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const site = await teamSite(tenant, "O horário do balcão da recepção é das oito às cinco.", false);
  expect(await teamOnlyOf(tenant, site)).toBe(false);
  for (const caller of ["RUNTIME_TEAM", "RUNTIME_CUSTOMER", "RUNTIME_SILENT", "APP_SAYING_TEAM"] as const)
  {
    expect(await seenBy(tenant, caller, site, "horário do balcão"), caller).toEqual(everything);
  }
});

it("changes the choice and changes it back at once, with nothing read again", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const site = await teamSite(tenant, "O ramal do almoxarifado da clínica é o duzentos.", false);
  const question = "ramal do almoxarifado";
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", site, question)).toEqual(everything);
  expect(
    await manage(tenant, "set_source_agents", { sourceId: site, agentIds: null, teamOnly: true }, DoneSchema),
  ).toEqual({ done: true });
  expect(await teamOnlyOf(tenant, site)).toBe(true);
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", site, question)).toEqual(nothing);
  expect(await seenBy(tenant, "RUNTIME_TEAM", site, question)).toEqual(everything);
  // Left out, the choice stays as it is.
  await manage(tenant, "set_source_agents", { sourceId: site, agentIds: null }, DoneSchema);
  expect(await teamOnlyOf(tenant, site)).toBe(true);
  expect(
    await manage(
      tenant,
      "set_source_agents",
      { sourceId: site, agentIds: null, teamOnly: false },
      DoneSchema,
    ),
  ).toEqual({ done: true });
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", site, question)).toEqual(everything);
  // The same through the site's own call, which keeps the choice when it says nothing.
  await manage(tenant, "add_source", {
    kind: "SITE",
    address: "https://novo.exemplo.test/",
    language: "portuguese",
    siteId: site,
    hasSignIn: false,
    teamOnly: true,
  }, SourceIdSchema);
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", site, question)).toEqual(nothing);
  await manage(tenant, "add_source", {
    kind: "SITE",
    address: "https://novo.exemplo.test/",
    language: "portuguese",
    siteId: site,
    hasSignIn: false,
  }, SourceIdSchema);
  expect(await teamOnlyOf(tenant, site)).toBe(true);
});

it("keeps a correction closed to customers, also after its site is removed", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const site = await teamSite(tenant, "A senha do cofre da diretoria fica com a secretária.", true);
  const found = SearchSchema.parse(
    (await (async () =>
    {
      const client = await connect(tenant, "agent-one", "/mcp", "RUNTIME_TEAM");
      try
      {
        return await client.callTool({ name: "search", arguments: { question: "cofre da diretoria" } });
      }
      finally
      {
        await client.close();
      }
    })()).structuredContent,
  );
  const key = found.passages[0]?.key ?? "";
  expect(key).not.toBe("");
  const correction = (await manage(tenant, "add_note", {
    text: "A senha do cofre da diretoria agora fica com o gerente.",
    language: "portuguese",
    replaces: { key, version: 1 },
  }, SourceIdSchema)).sourceId;
  expect(await teamOnlyOf(tenant, correction)).toBe(true);
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", correction, "cofre da diretoria")).toEqual(nothing);
  expect(
    await manage(
      tenant,
      "set_source_agents",
      { sourceId: site, agentIds: null, teamOnly: false },
      DoneSchema,
    ),
  )
    .toEqual({ done: true });
  // The choice moves with the corrections, and moves back.
  expect(await teamOnlyOf(tenant, correction)).toBe(false);
  await manage(tenant, "set_source_agents", { sourceId: site, agentIds: null, teamOnly: true }, DoneSchema);
  expect(await teamOnlyOf(tenant, correction)).toBe(true);
  const removed = await manage(tenant, "remove_source", { sourceId: site }, DoneSchema);
  expect(removed).toEqual({ done: true });
  // The site is gone and its correction is not: it keeps the site's limit.
  expect(await teamOnlyOf(tenant, correction)).toBe(true);
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", correction, "cofre da diretoria")).toEqual(nothing);
  expect(await seenBy(tenant, "RUNTIME_SILENT", correction, "cofre da diretoria")).toEqual(nothing);
  expect(await seenBy(tenant, "RUNTIME_TEAM", correction, "cofre da diretoria")).toEqual(everything);
});

interface KeyRow
{
  readonly key: string;
}

interface SourceRows
{
  readonly id: string;
  readonly below: string;
}

interface ReachRow
{
  readonly agents: readonly string[];
  readonly team: boolean;
}

interface CountRow
{
  readonly count: string;
}

/** The key of the only passage that answers of a source. */
async function keyOf(sourceId: string): Promise<string>
{
  const { rows } = await owner.query<KeyRow>(
    `SELECT 'd_' || p.document_id || '/' || p.path AS key
     FROM passage p JOIN document d ON d.id = p.document_id
       JOIN document_version v ON v.id = p.version_id AND v.closed_at IS NULL WHERE d.source_id = $1`,
    [sourceId],
  );
  const [row] = rows;
  if (row === undefined || rows.length > 1) throw new Error("The source has not one passage");
  return row.key;
}

/** Every row of the customer below its sources, by the source, as the database has it. */
async function rowsBelow(tenant: string): Promise<ReadonlyMap<string, string>>
{
  const { rows } = await owner.query<SourceRows>(
    `SELECT s.id, jsonb_build_object('source', to_jsonb(s), 'documents', (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id)
         FROM document d WHERE d.source_id = s.id),
       'versions', (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM document_version v
         JOIN document d ON d.id = v.document_id WHERE d.source_id = s.id),
       'passages', (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM passage p
         JOIN document d ON d.id = p.document_id WHERE d.source_id = s.id))::text AS below
     FROM source s WHERE s.tenant_id = $1`,
    [tenant],
  );
  return new Map(rows.map(({ below, id }) => [id, below]));
}

/** How many rows the customer has in each table that keeps what was read. */
async function countsOf(tenant: string): Promise<readonly number[]>
{
  const tables = [
    "source",
    "document",
    "document_version",
    "document_original",
    "passage",
    "source_problem",
    "site_address",
  ];
  return Promise.all(tables.map(async (table) =>
    Number(
      (await owner.query<CountRow>(
        `SELECT count(*) AS count FROM ${table} WHERE tenant_id = $1`,
        [tenant],
      )).rows[0]?.count,
    )
  ));
}

it("erases a site for good and keeps what the team corrected, for the same agents and only for the team", async () =>
{
  const [tenant, neighbour] = [`tenant-${randomUUID()}`, `tenant-${randomUUID()}`];
  const address = `https://${randomUUID()}.exemplo.test/`;
  const siteOf = async (customer: string): Promise<string> =>
  {
    const siteId = randomUUID();
    await manage(customer, "add_source", {
      kind: "SITE",
      address,
      language: "portuguese",
      siteId,
      hasSignIn: false,
      agentIds: ["agent-one"],
      teamOnly: true,
    }, SourceIdSchema);
    for (const text of ["A chave do cofre fica na portaria.", "A chave do cofre fica na secretaria."])
    {
      await manage(customer, "keep_site_page", {
        siteId,
        url: address,
        html: `<title>Cofre</title><p>${text}</p>`,
        useNow: false,
      }, AnythingSchema);
    }
    return siteId;
  };
  const [site, other] = [await siteOf(tenant), await siteOf(neighbour)];
  const noteOn = async (sourceId: string, version: number, text: string): Promise<string> =>
    (await manage(tenant, "add_note", {
      text,
      language: "portuguese",
      replaces: { key: await keyOf(sourceId), version },
    }, SourceIdSchema)).sourceId;
  const correction = await noteOn(site, 2, "A chave do cofre fica com o gerente.");
  const again = await noteOn(correction, 1, "O gerente guarda a chave na gaveta.");
  const before = await rowsBelow(tenant);
  const untouched = await rowsBelow(neighbour);

  const erase = { sourceId: site, keepCorrections: true };
  expect(await manage(tenant, "erase_source", erase, DoneSchema)).toEqual({ done: true });
  const after = await rowsBelow(tenant);
  // Two notes, each with its document, its version and its passage, and nothing else of the customer.
  expect(await countsOf(tenant)).toEqual([2, 2, 2, 0, 2, 0, 0]);
  expect(after).toEqual(new Map([...before].filter(([id]) => id === correction || id === again)));
  const { rows: reach } = await owner.query<ReachRow>(
    "SELECT agent_ids AS agents, team_only AS team FROM source WHERE tenant_id = $1",
    [tenant],
  );
  expect(reach).toEqual([{ agents: ["agent-one"], team: true }, { agents: ["agent-one"], team: true }]);
  // Both notes are found by their own words.
  expect(await seenBy(tenant, "RUNTIME_TEAM", correction, "cofre")).toEqual({ ...everything, passages: 2 });
  expect(await seenBy(tenant, "RUNTIME_CUSTOMER", correction, "cofre")).toEqual(nothing);
  expect(await rowsBelow(neighbour)).toEqual(untouched);

  // Again, for the other customer's site, and for a note, it changes nothing.
  for (const sourceId of [site, other, correction])
  {
    expect(await manage(tenant, "erase_source", { ...erase, sourceId }, DoneSchema)).toEqual({ done: true });
  }
  expect(await rowsBelow(tenant)).toEqual(after);
  expect(await rowsBelow(neighbour)).toEqual(untouched);
});

it("erases the corrections of a site with it when nobody asks to keep them", async () =>
{
  for (const choice of [{}, { keepCorrections: false }])
  {
    const tenant = `tenant-${randomUUID()}`;
    const site = await teamSite(tenant, "O gerador da clínica fica no subsolo.", false);
    await manage(tenant, "add_note", {
      text: "O gerador agora fica no telhado.",
      language: "portuguese",
      replaces: { key: await keyOf(site), version: 1 },
    }, SourceIdSchema);
    expect(await manage(tenant, "erase_source", { sourceId: site, ...choice }, DoneSchema)).toEqual({
      done: true,
    });
    expect(await countsOf(tenant)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  }
});

it("gives the original of a team-only document only to the team, and sees it all with no agent", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const site = await teamSite(tenant, "O mapa da sala de reuniões da diretoria está no segundo andar.", true);
  const listed = await manage(tenant, "list_documents", { sourceId: site }, DocumentsSchema);
  expect(listed.documents).toHaveLength(1);
  // The owner's path, with no agent, lists and reads it whatever it says about who asks.
  const client = await connect(tenant, undefined, "/mcp/platform", "RUNTIME_CUSTOMER");
  try
  {
    const read = await client.callTool({
      name: "read_document",
      arguments: { document: listed.documents[0]?.document ?? "" },
    });
    expect(FoundSchema.parse(read.structuredContent).found).toBe(true);
  }
  finally
  {
    await client.close();
  }
});
