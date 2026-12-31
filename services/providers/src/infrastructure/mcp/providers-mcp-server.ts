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
import type { IProviderTools } from "../../application/providers/provider-tools-contract.ts";
import { reportError } from "../sentry/error-reports.ts";
import { registerModelProviderTools, registerPlatformProviderTools } from "./provider-tools-registration.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** The largest request body the server reads: no tool takes a file, so a call is small. */
const maxRequestBodySize = 4 * 1024 * 1024;

/** A caller sends the headers of its person, groups and members: the default 16 KB is too small for them. */
const maxHeaderSize = 64 * 1024;

/** What the service's MCP server reads and where it logs each result's size. */
export interface ProvidersMcpDependencies
{
  readonly tools: IProviderTools;
  readonly log: ResultLog;
  /** Checks the access of a call and returns the platform it was issued to. */
  readonly verifyAccess: AccessVerifier;
  /** The platforms trusted to name another one, as the Runtime is: it calls for many platforms. */
  readonly trustedPlatforms: ReadonlySet<string>;
}

function first(value: string | string[] | undefined): string | null
{
  return typeof value === "string" ? value : null;
}

/** The access of a call: the token of an `Authorization: Bearer` header. */
function bearer(request: IncomingMessage): string
{
  const value = first(request.headers.authorization);
  const match = value === null ? null : /^Bearer (\S+)$/u.exec(value);
  const token = match?.[1];
  if (token === undefined) throw new AccessRefused("malformed");
  return token;
}

/** Who a call is for, and whether the access that made it belongs to a trusted platform. */
interface CallerOfAccess
{
  readonly caller: PlatformCaller;
  readonly trusted: boolean;
}

/** For whom the call is made, from its verified access and Runtime-style headers; refusals carry their status. */
async function callerOf(
  request: IncomingMessage,
  dependencies: ProvidersMcpDependencies,
  surface: ProvidersSurface,
): Promise<CallerOfAccess>
{
  const platformId = await dependencies.verifyAccess(bearer(request));
  const trusted = dependencies.trustedPlatforms.has(platformId);
  const headers = { get: (name: string) => first(request.headers[name]) };
  // Only the platform's own path takes a call for the whole customer, with no agent: the model's path needs one.
  return {
    caller: surface === "PLATFORM"
      ? readPlatformCaller(headers, { platformId, trusted })
      : readServiceCaller(headers, { platformId, trusted }),
    trusted,
  };
}

function refusalStatus(error: unknown): number | null
{
  if (error instanceof AccessRefused) return 401;
  if (error instanceof AccessKeysUnavailable) return 503;
  if (error instanceof CallerRefused) return 403;
  if (error instanceof CallerHeaderInvalid) return 400;
  return null;
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: ProvidersMcpDependencies,
  surface: ProvidersSurface,
): Promise<void>
{
  let caller: PlatformCaller;
  let trusted: boolean;
  try
  {
    ({ caller, trusted } = await callerOf(request, dependencies, surface));
  }
  catch (error)
  {
    const status = refusalStatus(error);
    if (status === null) throw error;
    response.writeHead(status).end();
    return;
  }
  // The history, the preferences and the offers are kept by platform, customer and agent: a call that does not name
  // its customer is refused.
  const customer = caller.tenantId;
  if (customer === undefined)
  {
    response.writeHead(400).end();
    return;
  }
  // Stateless: one server for each call, so nothing from one agent reaches another's call. It serves a client of
  // 2026-07-28 and one of 2025-11-25 at the same address.
  const named = {
    platformId: caller.platformId,
    tenantId: customer,
    trusted,
    ...(caller.personId === undefined ? {} : { personId: caller.personId }),
    ...(caller.groupId === undefined ? {} : { groupId: caller.groupId }),
    ...(caller.personGroupIds === undefined ? {} : { personGroupIds: caller.personGroupIds }),
    ...(caller.workId === undefined ? {} : { work: caller.workId }),
    ...(caller.messageId === undefined ? {} : { messageId: caller.messageId }),
  };
  const agentId = caller.agentId;
  // The model's call always names its agent, since it is read with one; the check keeps that in the types.
  if (surface === "MODEL" && agentId === undefined)
  {
    response.writeHead(400).end();
    return;
  }
  const handler = createMcpHandler(() =>
  {
    const server = new McpServer({ name: "jarvix-providers", version: "0.1.0" });
    if (surface === "PLATFORM")
    {
      registerPlatformProviderTools(
        server,
        agentId === undefined ? named : { ...named, agentId },
        dependencies.tools,
        dependencies.log,
      );
    }
    else if (agentId !== undefined)
    {
      registerModelProviderTools(server, { ...named, agentId }, dependencies.tools, dependencies.log);
    }
    return server;
  }, { maxRequestBodySize });
  response.on("close", () => void handler.close());
  await mcpRequestListener(handler, { maxRequestBodySize })(request, response);
}

/** Who is served by a path: a run's model at /mcp, the platform's own client at /mcp/platform. */
type ProvidersSurface = "MODEL" | "PLATFORM";

/** Each path offers one set of tools, with the same access check and nearly the same reading of the caller. */
const surfaces: Readonly<Record<string, ProvidersSurface>> = {
  "/mcp": "MODEL",
  "/mcp/platform": "PLATFORM",
};

/** The HTTP server the clients call: the run's model at /mcp, the platform's own client at /mcp/platform. */
export function providersMcpHttpServer(dependencies: ProvidersMcpDependencies): Server
{
  return createServer({ maxHeaderSize }, (request, response) =>
  {
    const surface = surfaces[new URL(request.url ?? "/", "http://localhost").pathname];
    if (surface === undefined)
    {
      response.writeHead(404).end();
      return;
    }
    answer(request, response, dependencies, surface).catch((error: unknown) =>
    {
      reportError(error, { operation: "door" });
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}
