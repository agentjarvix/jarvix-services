import {
  type AccessConfiguration,
  AccessKeysUnavailable,
  AccessRefused,
  CallerHeaderInvalid,
  CallerRefused,
  createAccessVerifier,
  readServiceCaller,
  type ServiceCaller,
} from "@agentjarvix/sdk/access";
import { mcpRequestListener } from "@agentjarvix/sdk/mcp";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { reportError } from "../sentry/error-reports.ts";

/** The largest request body the door reads: no tool takes a file, so a call is small. */
const maxRequestBodySize = 4 * 1024 * 1024;

/** A caller sends the headers of its person, groups and members: the default 16 KB is too small for them. */
const maxHeaderSize = 64 * 1024;

/** How the door checks a call: the provider that issues the accesses, and the callers trusted to name any application. */
export interface CitiesDoorConfiguration
{
  readonly access: AccessConfiguration;
  /** The applications, as the access names them, that may ask for another application, as the Runtime's client does. */
  readonly trustedApplications: ReadonlySet<string>;
}

/** What the door says about a call, never the access or a header's value. */
export interface CitiesDoorEntry
{
  readonly status: number;
  readonly run?: ServiceCaller["run"];
}

/** The tools offered to one call. */
export type CitiesToolServer = (caller: ServiceCaller) => McpServer;

export interface CitiesDoorDependencies
{
  /** Each path offers one set of tools, with the same access check and the same reading of the caller. */
  readonly servers: Readonly<Record<"/mcp" | "/mcp/application", CitiesToolServer>>;
  readonly log: (entry: CitiesDoorEntry) => void;
}

const bearerPrefix = /^Bearer\s+(\S+)$/iu;

function singleHeader(request: IncomingMessage, name: string): string | undefined
{
  const value = request.headers[name];
  return Array.isArray(value) ? undefined : value;
}

/** The status a failed check answers, or undefined for a failure that is the service's own. */
function refusalStatus(error: unknown): number | undefined
{
  if (error instanceof AccessRefused) return 401;
  if (error instanceof AccessKeysUnavailable) return 503;
  if (error instanceof CallerRefused) return 403;
  if (error instanceof CallerHeaderInvalid) return 400;
  return undefined;
}

/** The caller of a call: its access checked, then who it asks for read from the headers. */
async function callerOf(
  request: IncomingMessage,
  verify: (access: string) => Promise<string>,
  trustedApplications: ReadonlySet<string>,
): Promise<ServiceCaller>
{
  const access = bearerPrefix.exec(singleHeader(request, "authorization") ?? "")?.[1];
  if (access === undefined) throw new AccessRefused("malformed");
  const applicationId = await verify(access);
  return readServiceCaller(
    { get: (name) => singleHeader(request, name) ?? null },
    { applicationId, trusted: trustedApplications.has(applicationId) },
  );
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  caller: ServiceCaller,
  server: CitiesToolServer,
): Promise<void>
{
  // Stateless: one server for each call, so nothing from one caller reaches another's call. It serves a client of
  // 2026-07-28 and one of 2025-11-25 at the same address.
  const handler = createMcpHandler(() => server(caller), { maxRequestBodySize });
  response.on("close", () => void handler.close());
  await mcpRequestListener(handler, { maxRequestBodySize })(request, response);
}

/** The HTTP server the clients call: the run's model at /mcp, the applications' own clients at /mcp/application. */
export function createCitiesDoor(
  configuration: CitiesDoorConfiguration,
  dependencies: CitiesDoorDependencies,
): Server
{
  const verify = createAccessVerifier(configuration.access);
  const servers: Readonly<Record<string, CitiesToolServer>> = dependencies.servers;
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void>
  {
    const server = servers[new URL(request.url ?? "/", "http://localhost").pathname];
    if (server === undefined)
    {
      response.writeHead(404).end();
      return;
    }
    let caller: ServiceCaller;
    try
    {
      caller = await callerOf(request, verify, configuration.trustedApplications);
    }
    catch (error)
    {
      const status = refusalStatus(error);
      if (status === undefined) throw error;
      dependencies.log({ status });
      response.writeHead(status).end();
      return;
    }
    dependencies.log({ status: 200, ...(caller.run === undefined ? {} : { run: caller.run }) });
    await answer(request, response, caller, server);
  }
  return createServer({ maxHeaderSize }, (request, response) =>
  {
    handle(request, response).catch((error: unknown) =>
    {
      reportError(error, { operation: "door" });
      dependencies.log({ status: 500 });
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}
