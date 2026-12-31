import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { financesMcpHttpServer } from "../../src/infrastructure/mcp/finances-mcp-server.ts";
import type { ToolResultSize } from "../../src/infrastructure/mcp/tool-result-size.ts";
import { XlsxWriter } from "../../src/infrastructure/spreadsheet/xlsx-writer.ts";
import { InMemoryFinances } from "./in-memory-finances.ts";
import { InMemoryReceiptStorage } from "./in-memory-receipt-storage.ts";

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
  readonly headers: Readonly<Record<string, string>>;
}

/** The agent of the tests, and the customer it belongs to: two different ids, so nothing reads one as the other. */
const agent = { "x-jarvix-tenant": "customer-1", "x-jarvix-agent": "t-1" };

/** A private conversation of a person, through the Runtime, with the agent's cashbook allowed or not. */
export function privateCall(personId: string, extra: Readonly<Record<string, string>> = {}): Caller
{
  return {
    access: "access-of-jarvix-runtime",
    headers: { "x-jarvix-platform": "app-a", ...agent, "x-jarvix-person": personId, ...extra },
  };
}

/** A conversation of a group, through the Runtime: the person speaks in it. */
export function groupCall(
  personId: string,
  groupId: string,
  extra: Readonly<Record<string, string>> = {},
): Caller
{
  return privateCall(personId, { "x-jarvix-group": groupId, ...extra });
}

/** The platform itself, on nobody's behalf. */
export const platform: Caller = {
  access: "access-of-app-a",
  headers: { "x-jarvix-platform": "app-a", ...agent },
};
export const otherPlatform: Caller = {
  access: "access-of-app-b",
  headers: { "x-jarvix-platform": "app-b", ...agent },
};

interface Clock
{
  now: Date;
}

export interface McpHarness
{
  readonly store: InMemoryFinances;
  readonly storage: InMemoryReceiptStorage;
  readonly logged: ToolResultSize[];
  readonly url: URL;
  readonly platformUrl: URL;
  now: Date;
  close(): Promise<void>;
}

export async function startHarness(fileLimitBytes: number = 25 * 1024 * 1024): Promise<McpHarness>
{
  const store = new InMemoryFinances();
  const storage = new InMemoryReceiptStorage();
  const logged: ToolResultSize[] = [];
  const harness: Clock = { now: new Date("2026-12-24T12:00:00Z") };
  const server = financesMcpHttpServer({
    verify,
    trustedClients: new Set(["jarvix-runtime"]),
    log: (size) => logged.push(size),
    repository: store,
    storage,
    spreadsheets: new XlsxWriter(),
    now: () => harness.now,
    fileLimitBytes,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  const base = `http://127.0.0.1:${String(address.port)}`;
  return {
    store,
    storage,
    logged,
    url: new URL(`${base}/mcp`),
    platformUrl: new URL(`${base}/mcp/platform`),
    get now(): Date
    {
      return harness.now;
    },
    set now(value: Date)
    {
      harness.now = value;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** An MCP client of a caller, connected to the model's path or to the platform's. */
export async function connect(
  harness: McpHarness,
  caller: Caller,
  surface: "MODEL" | "PLATFORM" = "MODEL",
): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(surface === "PLATFORM" ? harness.platformUrl : harness.url, {
      requestInit: { headers: { authorization: `Bearer ${caller.access}`, ...caller.headers } },
    }),
  );
  return client;
}

/** The result of one tool call: its structured content, as any value the test then reads with a schema. */
export async function call(
  harness: McpHarness,
  caller: Caller,
  name: string,
  input: Record<string, unknown>,
  surface: "MODEL" | "PLATFORM" = "MODEL",
): Promise<unknown>
{
  const client = await connect(harness, caller, surface);
  try
  {
    const result = await client.callTool({ name, arguments: input });
    return result.structuredContent;
  }
  finally
  {
    await client.close();
  }
}
