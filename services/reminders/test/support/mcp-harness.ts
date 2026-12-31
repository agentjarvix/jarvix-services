import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { z } from "zod";
import { remindersMcpHttpServer } from "../../src/infrastructure/mcp/reminders-mcp-server.ts";
import type { ToolResultSize } from "../../src/infrastructure/mcp/tool-result-size.ts";
import { InMemoryReminders } from "./in-memory-reminders.ts";
import { noRoutines } from "./no-routines.ts";

/** Accesses made for this run, each naming the application it was issued to. */
const applicationOf = new Map<string, string>([
  ["access-of-app-a", "app-a"],
  ["access-of-app-b", "app-b"],
  ["access-of-jarvix-runtime", "jarvix-runtime"],
]);
const verify: AccessVerifier = (access) =>
{
  const applicationId = applicationOf.get(access);
  return applicationId === undefined
    ? Promise.reject(new AccessRefused("signature"))
    : Promise.resolve(applicationId);
};

/** One call of a caller: its access and the headers that say for whom it is made. */
export interface Caller
{
  readonly access: string;
  readonly headers: Record<string, string>;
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
    "x-jarvix-application": "app-a",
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
  readonly applicationUrl: URL;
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
    applicationUrl: new URL(`http://127.0.0.1:${String(address.port)}/mcp/application`),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The tools only the application's own client calls, which the service serves at /mcp/application. */
const applicationTools: ReadonlySet<string> = new Set([
  "ask_proposals",
  "fire_talk_alerts",
  "complete_work_reminders",
  "erase_group",
  "erase_person",
  "erase_tenant",
  "link_work_reminder",
  "record_routine_run",
  "set_work_reminders_open",
]);

/** An MCP client of a caller, connected to the harness: to the model's path, or to the application's. */
export async function connect(
  harness: McpHarness,
  caller: Caller,
  surface: "MODEL" | "APPLICATION" = "MODEL",
): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(surface === "APPLICATION" ? harness.applicationUrl : harness.url, {
      requestInit: { headers: { authorization: `Bearer ${caller.access}`, ...caller.headers } },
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
  const client = await connect(harness, caller, applicationTools.has(name) ? "APPLICATION" : "MODEL");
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
