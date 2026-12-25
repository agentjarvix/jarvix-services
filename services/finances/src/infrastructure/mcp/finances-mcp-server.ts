import {
  AccessKeysUnavailable,
  AccessRefused,
  type AccessVerifier,
  CallerHeaderInvalid,
  CallerRefused,
  readServiceCaller,
  type ServiceCaller,
} from "@agentjarvix/sdk/access";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { IFinanceRepository } from "../../domain/repositories/finance/i-finance-repository.ts";
import type { IReceiptStorage } from "../../domain/repositories/finance/i-receipt-storage.ts";
import type { ISpreadsheetWriter } from "../../domain/repositories/finance/i-spreadsheet-writer.ts";
import { registerApplicationFinanceTools } from "./finance-application-tools.ts";
import { registerFinanceFileTools } from "./finance-file-tools.ts";
import { registerFinanceTools } from "./finance-tools.ts";
import { financesAudience } from "./finances-audience.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** A caller sends the headers of its person, groups and members: the default 16 KB is too small for them. */
const maxHeaderSize = 64 * 1024;

/** What the finances MCP server reads and writes, and where it logs each result's size. */
export interface FinancesMcpDependencies
{
  readonly verify: AccessVerifier;
  /** The client ids of the callers trusted to name any application, as the Runtime is; from configuration. */
  readonly trustedClients: ReadonlySet<string>;
  readonly log: ResultLog;
  readonly repository: IFinanceRepository;
  readonly storage: IReceiptStorage;
  readonly spreadsheets: ISpreadsheetWriter;
  readonly now: () => Date;
  /** The most the files of one export may have together, and half of what one call may carry. */
  readonly fileLimitBytes: number;
}

/** Who is served by a path: a run's model at /mcp, the application's own client at /mcp/application. */
export type FinancesSurface = "MODEL" | "APPLICATION";

const surfaces: Readonly<Record<string, FinancesSurface>> = {
  "/mcp": "MODEL",
  "/mcp/application": "APPLICATION",
};

/** The tools offered to one call on one path, for the cashbooks the caller opens. */
export function createFinancesMcpServer(
  caller: ServiceCaller,
  dependencies: FinancesMcpDependencies,
  surface: FinancesSurface,
): McpServer
{
  const server = new McpServer({ name: "finances", version: "0.1.0" });
  const tools = {
    repository: dependencies.repository,
    storage: dependencies.storage,
    spreadsheets: dependencies.spreadsheets,
    now: dependencies.now,
    log: dependencies.log,
    exportLimitBytes: dependencies.fileLimitBytes,
  };
  if (surface === "APPLICATION")
  {
    registerApplicationFinanceTools(server, {
      applicationId: caller.applicationId,
      tenantId: caller.tenantId,
    }, tools);
    return server;
  }
  const audience = financesAudience(caller);
  registerFinanceTools(server, audience, tools);
  registerFinanceFileTools(server, audience, tools);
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
  dependencies: FinancesMcpDependencies,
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

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: FinancesMcpDependencies,
  surface: FinancesSurface,
): Promise<void>
{
  const caller = await callerOf(request, dependencies);
  if (typeof caller === "number")
  {
    response.writeHead(caller).end();
    return;
  }
  // Stateless: one server and one transport for each call, so nothing from one person reaches another's call.
  const server = createFinancesMcpServer(caller, dependencies, surface);
  // Without a session id generator the transport keeps no session.
  const transport = new StreamableHTTPServerTransport({
    enableJsonResponse: true,
    // A file travels as base64, a third larger than itself; the SDK refuses more than 4 MiB unless it is told.
    maxRequestBodySize: 2 * dependencies.fileLimitBytes,
  });
  response.on("close", () =>
  {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response);
}

/** The HTTP server the clients call: the Runtime's run at /mcp, the application itself at /mcp/application. */
export function financesMcpHttpServer(dependencies: FinancesMcpDependencies): Server
{
  return createServer({ maxHeaderSize }, (request, response) =>
  {
    const surface = surfaces[new URL(request.url ?? "/", "http://localhost").pathname];
    if (surface === undefined)
    {
      response.writeHead(404).end();
      return;
    }
    answer(request, response, dependencies, surface).catch(() =>
    {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}
