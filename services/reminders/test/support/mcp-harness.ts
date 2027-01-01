import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { z } from "zod";
import { remindersMcpHttpServer } from "../../src/infrastructure/mcp/reminders-mcp-server.ts";
import type { ToolResultSize } from "../../src/infrastructure/mcp/tool-result-size.ts";
import { InMemoryReminders } from "./in-memory-reminders.ts";
import { noRoutines } from "./no-routines.ts";

/** Accesses made for this run, each naming the platform it was issued to. */
const platformOf = new Map<string, string>([
  ["access-of-app-a", "app-a"],
  ["access-of-app-b", "app-b"],
  ["access-of-jarvix-runtime", "jarvix-runtime"],
]);
const verify: AccessVerifier = (access) =>
{
  const platformId = platformOf.get(access);
  return platformId === undefined
    ? Promise.reject(new AccessRefused("signature"))
    : Promise.resolve(platformId);
};

/** One call of a caller: its access and the headers that say for whom it is made. */
export interface Caller
{
  readonly access: string;
  readonly headers: Record<string, string>;
}

/**
 * The headers of a call of the new kind. A caller is written with the id of its agent as `x-jarvix-tenant`; the call
 * names its platform, its customer (an id other than the agent's, so the two are never mistaken for each other) and
 * its agent. A caller that names its platform already (the Runtime) keeps it.
 */
export function newKindHeaders(caller: Caller): Record<string, string>
{
  const agent = caller.headers["x-jarvix-tenant"];
  if (agent === undefined || caller.headers["x-jarvix-agent"] !== undefined) return caller.headers;
  return {
    "x-jarvix-platform": caller.access.replace(/^access-of-/u, ""),
    ...caller.headers,
    "x-jarvix-tenant": `customer-of-${agent}`,
    "x-jarvix-agent": agent,
  };
}

export const appAPerson: Caller = {
  access: "access-of-app-a",
  headers: { "x-jarvix-tenant": "t-1", "x-jarvix-person": "person-1" },
};
export const appAGroup: Caller = {
  access: "access-of-app-a",
  headers: { "x-jarvix-tenant": "t-1", "x-jarvix-person": "person-1", "x-jarvix-group": "group-1" },
};
export const throughRuntime: Caller = {
  access: "access-of-jarvix-runtime",
  headers: {
    "x-jarvix-platform": "app-a",
    "x-jarvix-tenant": "t-1",
    "x-jarvix-person": "person-1",
    "x-jarvix-run": "CAPTURE",
  },
};
export const appBSameIds: Caller = {
  access: "access-of-app-b",
  headers: { "x-jarvix-tenant": "t-1", "x-jarvix-person": "person-1" },
};

/** The server of a test, in memory, with what it logged. */
export interface McpHarness
{
  readonly store: InMemoryReminders;
  readonly logged: ToolResultSize[];
  readonly url: URL;
  readonly platformUrl: URL;
  close(): Promise<void>;
}

/** A moment well before the alerts of the tests, as a clock that never moves. */
export const fixedNow = new Date("2026-12-24T12:00:00Z");

export async function startHarness(): Promise<McpHarness>
{
  const store = new InMemoryReminders();
  const logged: ToolResultSize[] = [];
  const server = remindersMcpHttpServer({
    verify,
    trustedClients: new Set(["jarvix-runtime"]),
    log: (size) => logged.push(size),
    reminders: store,
    routines: noRoutines,
    maximumActiveRoutines: 10,
    now: () => fixedNow,
    timeZone: "America/Sao_Paulo",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  return {
    store,
    logged,
    url: new URL(`http://127.0.0.1:${String(address.port)}/mcp`),
    platformUrl: new URL(`http://127.0.0.1:${String(address.port)}/mcp/platform`),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The tools only the platform's own client calls, which the service serves at /mcp/platform. */
const platformTools: ReadonlySet<string> = new Set([
  "ask_proposals",
  "fire_talk_alerts",
  "complete_work_reminders",
  "erase_group",
  "erase_person",
  "erase_agent",
  "erase_tenant",
  "link_work_reminder",
  "record_routine_run",
  "set_work_reminders_open",
]);

/** An MCP client of a caller, connected to the harness: to the model's path, or to the platform's. */
export async function connect(
  harness: McpHarness,
  caller: Caller,
  surface: "MODEL" | "PLATFORM" = "MODEL",
): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(surface === "PLATFORM" ? harness.platformUrl : harness.url, {
      requestInit: { headers: { authorization: `Bearer ${caller.access}`, ...newKindHeaders(caller) } },
    }),
  );
  return client;
}

/** One tool call of a caller, its structured result read with the schema. */
export async function tool<Schema extends z.ZodType>(
  harness: McpHarness,
  caller: Caller,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = await connect(harness, caller, platformTools.has(name) ? "PLATFORM" : "MODEL");
  try
  {
    const result = await client.callTool({ name, arguments: input });
    return schema.parse(result.structuredContent);
  }
  finally
  {
    await client.close();
  }
}
