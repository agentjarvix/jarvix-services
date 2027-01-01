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
import type { IReminderRepository } from "../../domain/repositories/reminder/i-reminder-repository.ts";
import type { IRoutineRepository } from "../../domain/repositories/routine/i-routine-repository.ts";
import { reportError } from "../sentry/error-reports.ts";
import { type PlatformCustomerCaller, scopeOf, withAgent, withCustomer } from "./customer-caller.ts";
import { registerReminderResources } from "./reminder-resources.ts";
import { registerPlatformReminderTools, registerReminderTools } from "./reminder-tools.ts";
import { reminderAudience } from "./reminders-audience.ts";
import { registerPlatformRoutineTools, registerRoutineTools } from "./routine-tools.ts";
import type { ResultLog } from "./tool-result-size.ts";

/** A caller sends the headers of its person, groups and members: the default 16 KB is too small for them. */
const maxHeaderSize = 64 * 1024;

/** The largest request body the server reads: no tool takes a file, so a call is small. */
const maxRequestBodySize = 4 * 1024 * 1024;

/** What the reminders MCP server reads and writes, and where it logs each result's size. */
export interface RemindersMcpDependencies
{
  readonly verify: AccessVerifier;
  /** The client ids of the callers trusted to name any platform, as the Runtime is; from configuration. */
  readonly trustedClients: ReadonlySet<string>;
  readonly log: ResultLog;
  readonly reminders: IReminderRepository;
  readonly routines: IRoutineRepository;
  /** How many routines a person, or a Group, may have active at once. */
  readonly maximumActiveRoutines: number;
  readonly now: () => Date;
  /** The time zone of local dates and times when the platform gives none. */
  readonly timeZone: string;
}

/** Who is served by a path: a run's model at /mcp, the platform's own client at /mcp/platform. */
export type RemindersSurface = "MODEL" | "PLATFORM";

const surfaces: Readonly<Record<string, RemindersSurface>> = {
  "/mcp": "MODEL",
  "/mcp/platform": "PLATFORM",
};

/**
 * The tools and resources offered to one call on one path, for the person and group the caller names. Only the platform's
 * path serves a call that names no agent, which is for the whole customer.
 */
export function createRemindersMcpServer(
  caller: PlatformCustomerCaller,
  dependencies: RemindersMcpDependencies,
  surface: RemindersSurface,
): McpServer
{
  const server = new McpServer({ name: "reminders", version: "0.1.0" });
  if (surface === "PLATFORM")
  {
    registerPlatformReminderTools(server, caller, dependencies);
    registerPlatformRoutineTools(server, caller, dependencies);
    return server;
  }
  const audience = reminderAudience(withAgent(caller));
  registerReminderTools(server, audience, dependencies);
  registerRoutineTools(server, audience, dependencies);
  registerReminderResources(server, audience, dependencies);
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
  dependencies: RemindersMcpDependencies,
  surface: RemindersSurface,
): Promise<PlatformCustomerCaller | number>
{
  const access = bearer(request);
  if (access === undefined) return 401;
  try
  {
    const platformId = await dependencies.verify(access);
    const headers = { get: (name: string) => header(request, name.toLowerCase()) ?? null };
    const verified = { platformId, trusted: dependencies.trustedClients.has(platformId) };
    // Only the platform's own path takes a call for the whole customer, with no agent: the model's path needs one.
    const caller: PlatformCaller = surface === "PLATFORM"
      ? readPlatformCaller(headers, verified)
      : readServiceCaller(headers, verified);
    // A call of the earlier kind names no customer: refused, never served as the agent's own.
    return withCustomer(caller) ?? 400;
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
  dependencies: RemindersMcpDependencies,
  surface: RemindersSurface,
): Promise<void>
{
  const caller = await callerOf(request, dependencies, surface);
  if (typeof caller === "number")
  {
    response.writeHead(caller).end();
    return;
  }
  // What the call says about its caller is kept as the latest, so a later alert reaches them in their zone.
  // A call for the whole customer names no agent to keep it for.
  if (caller.personId !== undefined && caller.agentId !== undefined)
  {
    await dependencies.reminders.noteCaller(
      scopeOf(withAgent(caller)),
      {
        personId: caller.personId,
        ...(caller.timeZone === undefined ? {} : { timeZone: caller.timeZone }),
        ...(caller.groupId === undefined || caller.groupMemberIds === undefined
          ? {}
          : { groupId: caller.groupId, groupMemberIds: caller.groupMemberIds }),
      },
      dependencies.timeZone,
    );
  }
  // Stateless: one server for each call, so nothing from one person reaches another's call. It serves a client of
  // 2026-07-28 and one of 2025-11-25 at the same address.
  const handler = createMcpHandler(() => createRemindersMcpServer(caller, dependencies, surface), {
    maxRequestBodySize,
  });
  response.on("close", () => void handler.close());
  await mcpRequestListener(handler, { maxRequestBodySize })(request, response);
}

/** The HTTP server the clients call: the Runtime's run at /mcp, the platform itself at /mcp/platform. */
export function remindersMcpHttpServer(dependencies: RemindersMcpDependencies): Server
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
      reportError(error, { door: surface });
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}
