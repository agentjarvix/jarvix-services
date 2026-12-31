import { AccessKeysUnavailable, AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { afterAll, beforeAll, expect, it } from "vitest";
import { financesMcpHttpServer } from "../src/infrastructure/mcp/finances-mcp-server.ts";
import { XlsxWriter } from "../src/infrastructure/spreadsheet/xlsx-writer.ts";
import { InMemoryFinances } from "./support/in-memory-finances.ts";
import { InMemoryReceiptStorage } from "./support/in-memory-receipt-storage.ts";
import {
  connect,
  groupCall,
  type McpHarness,
  platform,
  privateCall,
  startHarness,
} from "./support/mcp-harness.ts";

const modelTools = [
  "attach_receipt",
  "change_transaction_category",
  "confirm_card_bill",
  "delete_transaction",
  "export_cashbook",
  "find_transactions",
  "get_balances",
  "get_monthly_summary",
  "get_receipt",
  "list_cashbooks",
  "offer_monthly_summary",
  "pay_bill",
  "plan_card_bill",
  "record_installments",
  "save_cashbook",
  "save_finance_account",
  "save_transaction",
];
const platformTools = [
  "cancel_transaction",
  "change_sent_transaction",
  "erase_agent",
  "erase_group",
  "erase_person",
  "erase_tenant",
  "refund_transaction",
  "save_agent_account",
  "save_agent_cashbook",
  "send_transaction",
];

let harness: McpHarness;

beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

async function names(
  caller: Parameters<typeof connect>[1],
  surface: "MODEL" | "PLATFORM",
): Promise<string[]>
{
  const client = await connect(harness, caller, surface);
  try
  {
    return (await client.listTools()).tools.map(({ name }) => name).sort();
  }
  finally
  {
    await client.close();
  }
}

it("offers the model exactly the model tools at /mcp and the platform exactly its own at /mcp/platform", async () =>
{
  expect(await names(privateCall("person-1"), "MODEL")).toEqual(modelTools);
  expect(await names(groupCall("person-1", "group-1"), "MODEL")).toEqual(modelTools);
  expect(await names(platform, "PLATFORM")).toEqual(platformTools);
});

it("refuses a model tool on the platform's path, and a platform tool on the model's", async () =>
{
  const client = await connect(harness, platform, "PLATFORM");
  try
  {
    await expect(client.callTool({ name: "save_transaction", arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await client.close();
  }
  const model = await connect(harness, privateCall("person-1"), "MODEL");
  try
  {
    await expect(model.callTool({ name: "send_transaction", arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await model.close();
  }
});

const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
});

async function status(path: string, headers: Record<string, string>, url = harness.url): Promise<number>
{
  const response = await fetch(new URL(path, url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: initialize,
  });
  await response.arrayBuffer();
  return response.status;
}

it("refuses any other path, a missing or refused access, a foreign platform and a header that cannot be read", async () =>
{
  const named = { "x-jarvix-platform": "app-a", "x-jarvix-tenant": "customer-1", "x-jarvix-agent": "t-1" };
  const app = { authorization: "Bearer access-of-app-a" };
  expect(await status("/other", { ...app, ...named })).toBe(404);
  expect(await status("/mcp/platform/more", { ...app, ...named })).toBe(404);
  expect(await status("/mcp", { ...named })).toBe(401);
  expect(await status("/mcp", { authorization: "Bearer unknown", ...named })).toBe(401);
  expect(await status("/mcp", { ...app, ...named, "x-jarvix-platform": "app-b" })).toBe(403);
  expect(await status("/mcp", app)).toBe(400);
  expect(await status("/mcp", { ...app, ...named, "x-jarvix-agent": "%E0%A4%A" })).toBe(400);
  // A call of the new kind needs all three: the agent is never read as the customer, nor the customer as the agent.
  expect(await status("/mcp", { ...app, "x-jarvix-platform": "app-a", "x-jarvix-agent": "t-1" })).toBe(400);
  expect(await status("/mcp", { ...app, "x-jarvix-tenant": "customer-1", "x-jarvix-agent": "t-1" })).toBe(
    400,
  );
  // A call of the earlier kind names no customer, and the cashbooks are kept by customer: it is refused.
  expect(await status("/mcp", { ...app, "x-jarvix-tenant": "t-1" })).toBe(400);
});

it("takes a call for the whole customer, with no agent, only on the platform's path and only to erase the customer", async () =>
{
  const whole = { "x-jarvix-platform": "app-a", "x-jarvix-tenant": "customer-1" };
  const app = { authorization: "Bearer access-of-app-a" };
  // The model's path needs the agent, and a call that names no customer is refused on both.
  expect(await status("/mcp", { ...app, ...whole })).toBe(400);
  expect(await status("/mcp/platform", { ...app, "x-jarvix-platform": "app-a" })).toBe(400);
  expect(await status("/mcp/platform", { ...app, ...whole })).toBe(200);
  const client = await connect(harness, { access: "access-of-app-a", headers: whole }, "PLATFORM");
  try
  {
    expect((await client.callTool({ name: "erase_tenant", arguments: {} })).isError).not.toBe(true);
    // Every other platform tool is for one agent, and a call that names none cannot say which.
    expect((await client.callTool({ name: "erase_agent", arguments: {} })).isError).toBe(true);
    expect(
      (await client.callTool({ name: "save_agent_cashbook", arguments: { name: "Caixa", currency: "BRL" } }))
        .isError,
    ).toBe(true);
  }
  finally
  {
    await client.close();
  }
});

it("answers 503 when the provider's keys are unreadable", async () =>
{
  const verify: AccessVerifier = (access) =>
    access === "keys-down"
      ? Promise.reject(new AccessKeysUnavailable(new Error("down")))
      : Promise.reject(new AccessRefused("signature"));
  const server = financesMcpHttpServer({
    verify,
    trustedClients: new Set(),
    log: () => undefined,
    repository: new InMemoryFinances(),
    storage: new InMemoryReceiptStorage(),
    spreadsheets: new XlsxWriter(),
    now: () => new Date(),
    fileLimitBytes: 25 * 1024 * 1024,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  try
  {
    expect(
      await status(
        "/mcp",
        {
          authorization: "Bearer keys-down",
          "x-jarvix-platform": "app-a",
          "x-jarvix-tenant": "customer-1",
          "x-jarvix-agent": "t-1",
        },
        new URL(`http://127.0.0.1:${String(address.port)}`),
      ),
    ).toBe(503);
  }
  finally
  {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
