import {
  AccessKeysUnavailable,
  AccessRefused,
  type AccessVerifier,
  CallerHeaderInvalid,
  CallerRefused,
  type PlatformCaller,
  readPlatformCaller,
  readServiceCaller,
} from "@agentjarvix/sdk/access";
import { mcpRequestListener } from "@agentjarvix/sdk/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Asker, IKnowledgeRepository } from "../../domain/repositories/i-knowledge-repository.ts";
import { registerKeptDocumentTools } from "./kept-document-tools.ts";
import { type KeptOwners, keptOwnersOf } from "./kept-owners.ts";
import { registerKnowledgeManagementTools } from "./knowledge-management-tools.ts";
import { registerDocumentReadingTools, registerKnowledgeTools } from "./knowledge-tools.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** A caller sends the headers of its person and groups: the default 16 KB is too small for them. */
const maxHeaderSize = 64 * 1024;

/**
 * The largest request body the server reads: no tool takes a file, so a call is small. The platform's also brings a
 * whole page of a site.
 */
const maxRequestBodySizes: Readonly<Record<KnowledgeSurface, number>> = {
  MODEL: 1024 * 1024,
  PLATFORM: 6 * 1024 * 1024,
};

/** What the Knowledge Base MCP server reads, and where it logs each result's size. */
export interface KnowledgeMcpDependencies
{
  readonly verify: AccessVerifier;
  /** The client ids of the callers trusted to name any platform, as the Runtime is; from configuration. */
  readonly trustedClients: ReadonlySet<string>;
  readonly log: ResultLog;
  readonly knowledge: IKnowledgeRepository;
  /** The one host a file the person sent is downloaded from; null when uploads are not set up. */
  readonly uploadHost: string | null;
}

/** Who is served by a path: a run's model at /mcp, the platform's own client and Runtime at /mcp/platform. */
export type KnowledgeSurface = "MODEL" | "PLATFORM";

const surfaces: Readonly<Record<string, KnowledgeSurface>> = {
  "/mcp": "MODEL",
  "/mcp/platform": "PLATFORM",
};

/** Where the file that a document was read from is asked for, by the document's key or a passage's. */
const originalPath = /^\/originals\/([^/]+)$/u;

/**
 * A caller that names its customer. The knowledge belongs to the customer, so a call that names none is refused: the
 * agent's id is never read in its place. The agent is there on the model's path; on the platform's path it may be
 * missing, which says that the call is for the whole customer.
 */
export interface CustomerCaller extends PlatformCaller
{
  readonly tenantId: string;
  /** Who reads the reply. Only a trusted client can say it is the team; any other call, and one that says nothing, is a customer's. */
  readonly asker: Asker;
  /** Whose kept documents the call is about; null for a call with nobody, and for one of a client that is not trusted. */
  readonly owners: KeptOwners | null;
}

/** The header with which the Runtime says that everyone who reads the reply is on the team. Any other value, or none, is a customer. */
const askerHeader = "x-jarvix-asker";

/** The tools offered to one call on one path, for the platform and the tenant the caller names. */
export function createKnowledgeMcpServer(
  caller: CustomerCaller,
  dependencies: KnowledgeMcpDependencies,
  surface: KnowledgeSurface,
): McpServer
{
  const server = new McpServer({ name: "knowledge-base", version: "0.1.0" });
  const customer = { platformId: caller.platformId, tenantId: caller.tenantId };
  // What reads the documents finds, besides the customer's, what whoever the conversation is with asked to keep.
  const reader = caller.owners === null ? customer : { ...customer, owners: caller.owners.seen };
  // The model answers for the agent the Runtime named, and never for the one it says: a source limited to other agents
  // is not there for it. The platform's own path acts for the whole tenant and sees every source.
  if (surface === "PLATFORM")
  {
    // The call of an agent's erasure names the agent in its header; no other tool of this path acts for an agent.
    registerKnowledgeManagementTools(server, customer, dependencies, caller.agentId);
    registerKeptDocumentTools(server, customer, caller, dependencies);
    // A study of the tenant reads every source, so it reads the documents through this path as well.
    registerDocumentReadingTools(server, reader, dependencies);
  }
  else
  {
    // The model's path reads its caller with the agent required, so a call with no agent never gets here: if one did,
    // it would see every source, and that is refused instead.
    if (caller.agentId === undefined) throw new Error("The model's path needs the agent");
    registerKnowledgeTools(server, { ...reader, agentId: caller.agentId, asker: caller.asker }, dependencies);
  }
  return server;
}

function header(request: IncomingMessage, name: string): string | undefined
{
  const value = request.headers[name];
  return Array.isArray(value) ? undefined : value;
}

/** The access of a call: the token after `Bearer `, or undefined when there is none. */
function bearer(request: IncomingMessage): string | undefined
{
  const value = header(request, "authorization");
  const match = value === undefined ? null : /^Bearer (\S+)$/u.exec(value);
  return match?.[1];
}

/** The caller of a call, or the status that refuses it: 401 for a missing or refused access, 503 when keys are unavailable, 403 for a caller not allowed, 400 for a header that is not valid. */
async function callerOf(
  request: IncomingMessage,
  dependencies: KnowledgeMcpDependencies,
  surface: KnowledgeSurface,
): Promise<CustomerCaller | number>
{
  const access = bearer(request);
  if (access === undefined) return 401;
  try
  {
    const platformId = await dependencies.verify(access);
    const headers = { get: (name: string): string | null => header(request, name.toLowerCase()) ?? null };
    const verified = { platformId, trusted: dependencies.trustedClients.has(platformId) };
    // Only the platform's own path takes a call for the whole customer, with no agent: the model's path needs one.
    const caller = surface === "PLATFORM"
      ? readPlatformCaller(headers, verified)
      : readServiceCaller(headers, verified);
    // A call of the earlier kind names no customer. The knowledge is the customer's, so it is refused, not served as the agent's.
    if (caller.tenantId === undefined) return 400;
    const asker = verified.trusted && header(request, askerHeader) === "TEAM" ? "TEAM" : "CUSTOMER";
    const owners = verified.trusted ? keptOwnersOf((name) => header(request, name)) : null;
    return { ...caller, tenantId: caller.tenantId, asker, owners };
  }
  catch (error)
  {
    if (error instanceof AccessRefused) return 401;
    if (error instanceof AccessKeysUnavailable) return 503;
    if (error instanceof CallerRefused) return 403;
    if (error instanceof CallerHeaderInvalid) return 400;
    throw error;
  }
}

/** A part of an address as it was before it was encoded; empty, which is no key, when it was not encoded well. */
function decoded(part: string): string
{
  try
  {
    return decodeURIComponent(part);
  }
  catch
  {
    return "";
  }
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: KnowledgeMcpDependencies,
  surface: KnowledgeSurface,
): Promise<void>
{
  const caller = await callerOf(request, dependencies, surface);
  if (typeof caller === "number")
  {
    response.writeHead(caller).end();
    return;
  }
  const maxRequestBodySize = maxRequestBodySizes[surface];
  // Stateless: one server for each call, so nothing from one tenant reaches another's call.
  const handler = createMcpHandler(() => createKnowledgeMcpServer(caller, dependencies, surface), {
    maxRequestBodySize,
  });
  response.on("close", () => void handler.close());
  await mcpRequestListener(handler, { maxRequestBodySize })(request, response);
}

/** The file's own name, in the form a header can carry for any name: the encoded one, and a plain one for readers that need it. */
function dispositionOf(name: string): string
{
  const plain = name.replace(/[^\x20-\x7e]|["\\;]/g, "_");
  return `attachment; filename="${plain}"; filename*=UTF-8''${
    encodeURIComponent(name).replace(/['()*]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`)
  }`;
}

/** Gives the bytes of a file as they came: whoever prepares a document from it needs the file, and not its text. */
async function answerOriginal(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: KnowledgeMcpDependencies,
  encodedKey: string,
): Promise<void>
{
  const caller = await callerOf(request, dependencies, "PLATFORM");
  if (typeof caller === "number")
  {
    response.writeHead(caller).end();
    return;
  }
  if (request.method !== "GET")
  {
    response.writeHead(405, { allow: "GET" }).end();
    return;
  }
  const { platformId, tenantId, agentId, asker, owners } = caller;
  // A call that names its agent gets what that agent may read, and what its asker may; one for the whole customer gets all of it.
  const original = await dependencies.knowledge.readOriginal(
    {
      platformId,
      tenantId,
      ...(agentId === undefined ? {} : { agentId, asker }),
      ...(owners === null ? {} : { owners: owners.seen }),
    },
    decoded(encodedKey),
  );
  if (original === null)
  {
    response.writeHead(404).end();
    return;
  }
  dependencies.log({ tool: "original", bytes: original.content.byteLength });
  response.writeHead(200, {
    "content-type": original.contentType,
    "content-length": original.content.byteLength,
    ...(original.name === undefined ? {} : { "content-disposition": dispositionOf(original.name) }),
  }).end(original.content);
}

/** The HTTP server the clients call: the model at /mcp, the platform at /mcp/platform and /originals. It is never a public server: a call with no access gets none. */
export function knowledgeMcpHttpServer(dependencies: KnowledgeMcpDependencies): Server
{
  return createServer({ maxHeaderSize }, (request, response) =>
  {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const surface = surfaces[pathname];
    const key = originalPath.exec(pathname)?.[1];
    if (surface === undefined && key === undefined)
    {
      response.writeHead(404).end();
      return;
    }
    const answering = surface === undefined
      ? answerOriginal(request, response, dependencies, key ?? "")
      : answer(request, response, dependencies, surface);
    answering.catch(() =>
    {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}
