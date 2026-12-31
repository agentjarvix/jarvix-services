import {
  AccessKeysUnavailable,
  AccessRefused,
  type AccessVerifier,
  CallerHeaderInvalid,
  CallerRefused,
  readServiceCaller,
} from "@agentjarvix/sdk/access";
import { mcpRequestListener } from "@agentjarvix/sdk/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { IFinanceRepository } from "../../domain/repositories/finance/i-finance-repository.ts";
import type { IReceiptStorage } from "../../domain/repositories/finance/i-receipt-storage.ts";
import type { ISpreadsheetWriter } from "../../domain/repositories/finance/i-spreadsheet-writer.ts";
import { registerFinanceFileTools } from "./finance-file-tools.ts";
import { registerPlatformFinanceTools } from "./finance-platform-tools.ts";
import { registerFinanceTools } from "./finance-tools.ts";
import { type CustomerServiceCaller, financesAudience } from "./finances-audience.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** A caller sends the headers of its person, groups and members: the default 16 KB is too small for them. */
const maxHeaderSize = 64 * 1024;

/** What the finances MCP server reads and writes, and where it logs each result's size. */
export interface FinancesMcpDependencies
{
  readonly verify: AccessVerifier;
  /** The client ids of the callers trusted to name any platform, as the Runtime is; from configuration. */
  readonly trustedClients: ReadonlySet<string>;
  readonly log: ResultLog;
  readonly repository: IFinanceRepository;
  readonly storage: IReceiptStorage;
  readonly spreadsheets: ISpreadsheetWriter;
  readonly now: () => Date;
  /** The most the files of one export may have together, and half of what one call may carry. */
  readonly fileLimitBytes: number;
}

/** Who is served by a path: a run's model at /mcp, the platform's own client at /mcp/platform. */
export type FinancesSurface = "MODEL" | "PLATFORM";

const surfaces: Readonly<Record<string, FinancesSurface>> = {
  "/mcp": "MODEL",
  "/mcp/platform": "PLATFORM",
};

/** The tools offered to one call on one path, for the cashbooks the caller opens. */
export function createFinancesMcpServer(
  caller: CustomerServiceCaller,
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
  if (surface === "PLATFORM")
  {
    registerPlatformFinanceTools(server, {
      platformId: caller.platformId,
      tenantId: caller.tenantId,
      agentId: caller.agentId,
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
): Promise<CustomerServiceCaller | number>
{
  const access = bearer(request);
  if (access === undefined) return 401;
  try
  {
    const platformId = await dependencies.verify(access);
    const caller = readServiceCaller(
      { get: (name) => header(request, name.toLowerCase()) ?? null },
      { platformId, trusted: dependencies.trustedClients.has(platformId) },
    );
    // The cashbooks are kept by platform, customer and agent: a call that does not name its customer is refused.
    return caller.tenantId === undefined ? 400 : { ...caller, tenantId: caller.tenantId };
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
  // Stateless: one server for each call, so nothing from one person reaches another's call. It serves a client of
  // 2026-07-28 and one of 2025-11-25 at the same address. A file travels as base64, a third larger than itself: the
  // adapter and the handler each refuse more than 4 MiB unless they are told.
  const maxRequestBodySize = 2 * dependencies.fileLimitBytes;
  const handler = createMcpHandler(() => createFinancesMcpServer(caller, dependencies, surface), {
    maxRequestBodySize,
  });
  response.on("close", () => void handler.close());
  await mcpRequestListener(handler, { maxRequestBodySize })(request, response);
}

/** The HTTP server the clients call: the Runtime's run at /mcp, the platform itself at /mcp/platform. */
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
