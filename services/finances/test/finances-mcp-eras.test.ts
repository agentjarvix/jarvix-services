import { fileFromResource, maximumMcpFileBytes } from "@agentjarvix/sdk/mcp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type Caller, type McpHarness, platform, privateCall, startHarness } from "./support/mcp-harness.ts";
import { account, openedCashbook, transaction } from "./support/world.ts";

const ReceiptAnswer = z.looseObject({ receipt: z.looseObject({ id: z.string(), size: z.number() }) });
const Content = z.array(z.looseObject({ type: z.string(), resource: z.unknown().optional() }));

/** What the service takes as a receipt, which is less than a file of the contract. */
const receiptLimitBytes = 10 * 1024 * 1024;
const person = privateCall("person-1");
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

/** A client of one era, with the access and headers of its caller when it has them. */
async function connectOf(
  era: "modern" | "legacy",
  caller: Caller | undefined,
  url: URL = harness.url,
): Promise<Client>
{
  const client = new Client(
    { name: "test", version: "0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  const headers = caller === undefined ? {} : { authorization: `Bearer ${caller.access}`, ...caller.headers };
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  expect(client.getProtocolEra()).toBe(era);
  return client;
}

function fileOf(bytes: Uint8Array, name: string, mimeType: string)
{
  return { name, mimeType, size: bytes.length, data: Buffer.from(bytes).toString("base64") };
}

describe.each(["modern", "legacy"] as const)(
  "the finances service, for a %s client at the same address",
  (era) =>
  {
    it("lists the same tools on each path, each input closed to what it does not name", async () =>
    {
      for (
        const [caller, url, names] of [
          [person, harness.url, modelTools],
          [platform, harness.platformUrl, platformTools],
        ] as const
      )
      {
        const client = await connectOf(era, caller, url);
        try
        {
          const { tools } = await client.listTools();
          expect(tools.map((item) => item.name).sort()).toEqual(names);
          for (const item of tools) expect(item.inputSchema).toMatchObject({ additionalProperties: false });
        }
        finally
        {
          await client.close();
        }
      }
    });

    it("takes a receipt at the service's limit and gives it back, reads one past it as the service's refusal, and refuses one past the contract's own limit by its schema", async () =>
    {
      const book = await openedCashbook(harness, person, {
        owner: "ME",
        name: `Recibos ${era}`,
        currency: "BRL",
      });
      const bank = await account(harness, person, book.id, "Banco", "MONEY");
      const taxi = await account(harness, person, book.id, "Táxi", "EXPENSE");
      const saved = await transaction(harness, person, {
        cashbookId: book.id,
        date: "2026-11-10",
        amount: 32.5,
        fromAccountId: bank.id,
        toAccountId: taxi.id,
        description: "Táxi",
        status: "RECORDED",
      });
      const client = await connectOf(era, person);
      const attach = (bytes: Uint8Array) =>
        client.callTool({
          name: "attach_receipt",
          arguments: { transactionId: saved.id, file: fileOf(bytes, "nota.jpg", "image/jpeg") },
        });
      try
      {
        const largest = new Uint8Array(receiptLimitBytes).fill(7);
        const attached = await attach(largest);
        const receipt = ReceiptAnswer.parse(attached.structuredContent).receipt;
        expect(receipt.size).toBe(largest.length);
        const fetched = await client.callTool({ name: "get_receipt", arguments: { receiptId: receipt.id } });
        const file = fileFromResource(Content.parse(fetched.content)[1]?.resource);
        expect(Buffer.from(file.bytes).equals(Buffer.from(largest))).toBe(true);
        // The largest file of the contract reaches the tool through the transport, and the tool refuses it.
        const past = await attach(new Uint8Array(maximumMcpFileBytes).fill(7));
        expect(JSON.stringify(past.structuredContent)).toContain("bytes");
        // One byte more is refused before the tool, by the schema of the file.
        const over = await attach(new Uint8Array(maximumMcpFileBytes + 1).fill(7));
        expect(over.isError).toBe(true);
        expect(JSON.stringify(over.content)).toContain("size");
      }
      finally
      {
        await client.close();
      }
    });

    it("refuses an unknown tool as invalid params", async () =>
    {
      const client = await connectOf(era, person);
      try
      {
        await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toMatchObject({
          code: -32602,
        });
      }
      finally
      {
        await client.close();
      }
    });

    it("refuses a call without access with 401", async () =>
    {
      await expect(connectOf(era, undefined)).rejects.toMatchObject({ status: 401 });
    });
  },
);
