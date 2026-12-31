import {
  AccessKeysUnavailable,
  AccessRefused,
  type AccessVerifier,
  CallerHeaderInvalid,
  CallerRefused,
  readServiceCaller,
  type ServiceCaller,
} from "@agentjarvix/sdk/access";
import { mcpRequestListener } from "@agentjarvix/sdk/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { IKnowledgeRepository } from "../../domain/repositories/i-knowledge-repository.ts";
import { registerKnowledgeManagementTools } from "./knowledge-management-tools.ts";
import { registerKnowledgeTools } from "./knowledge-tools.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** A caller sends the headers of its person and groups: the default 16 KB is too small for them. */
const maxHeaderSize = 64 * 1024;

/** The largest request body the server reads: no tool takes a file, so a call is small. */
const maxRequestBodySize = 1024 * 1024;

/** What the Knowledge Base MCP server reads, and where it logs each result's size. */
export interface KnowledgeMcpDependencies
{
  readonly verify: AccessVerifier;
  /** The client ids of the callers trusted to name any application, as the Runtime is; from configuration. */
  readonly trustedClients: ReadonlySet<string>;
  readonly log: ResultLog;
  readonly knowledge: IKnowledgeRepository;
  /** The one host a file the person sent is downloaded from; null when uploads are not set up. */
  readonly uploadHost: string | null;
}

/** Who is served by a path: a run's model at /mcp, the application's own client and Runtime at /mcp/application. */
export type KnowledgeSurface = "MODEL" | "APPLICATION";

const surfaces: Readonly<Record<string, KnowledgeSurface>> = {
  "/mcp": "MODEL",
  "/mcp/application": "APPLICATION",
};

/** Where the file that a document was read from is asked for, by the document's key or a passage's. */
const originalPath = /^\/originals\/([^/]+)$/u;

/** The tools offered to one call on one path, for the application and the tenant the caller names. */
export function createKnowledgeMcpServer(
  caller: ServiceCaller,
  dependencies: KnowledgeMcpDependencies,
  surface: KnowledgeSurface,
): McpServer
{
  const server = new McpServer({ name: "knowledge-base", version: "0.1.0" });
  const scope = { applicationId: caller.applicationId, tenantId: caller.tenantId };
  if (surface === "APPLICATION") registerKnowledgeManagementTools(server, scope, dependencies);
  else registerKnowledgeTools(server, scope, dependencies);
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
): Promise<ServiceCaller | number>
{
  const access = bearer(request);
  if (access === undefined) return 401;
  try
  {
    const applicationId = await dependencies.verify(access);
    return readServiceCaller(
      { get: (name) => header(request, name.toLowerCase()) ?? null },
      { applicationId, trusted: dependencies.trustedClients.has(applicationId) },
    );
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
  const caller = await callerOf(request, dependencies);
  if (typeof caller === "number")
  {
    response.writeHead(caller).end();
    return;
  }
  // Stateless: one server for each call, so nothing from one tenant reaches another's call.
  const handler = createMcpHandler(() => createKnowledgeMcpServer(caller, dependencies, surface), {
    maxRequestBodySize,
  });
  response.on("close", () => void handler.close());
  await mcpRequestListener(handler, { maxRequestBodySize })(request, response);
}

/** Gives the bytes of a file as they came: whoever prepares a document from it needs the file, and not its text. */
async function answerOriginal(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: KnowledgeMcpDependencies,
  encodedKey: string,
): Promise<void>
{
  const caller = await callerOf(request, dependencies);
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
  const { applicationId, tenantId } = caller;
  const original = await dependencies.knowledge.readOriginal(
    { applicationId, tenantId },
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
  }).end(original.content);
}

/** The HTTP server the clients call: the model at /mcp, the application at /mcp/application and /originals. It is never a public server: a call with no access gets none. */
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
