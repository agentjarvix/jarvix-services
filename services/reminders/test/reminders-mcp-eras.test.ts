import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { appAPerson, type McpHarness, newKindHeaders, startHarness } from "./support/mcp-harness.ts";

const SavedSchema = z.object({ reminder: z.object({ title: z.string() }).optional() });

let harness: McpHarness;
beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

/** A client of one era, which sends its caller's access and headers when it has them. */
async function connectOf(era: "modern" | "legacy", authenticated = true): Promise<Client>
{
  const client = new Client(
    { name: "test", version: "0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(
    new StreamableHTTPClientTransport(harness.url, {
      requestInit: {
        headers: authenticated
          ? { authorization: `Bearer ${appAPerson.access}`, ...newKindHeaders(appAPerson) }
          : {},
      },
    }),
  );
  expect(client.getProtocolEra()).toBe(era);
  return client;
}

describe.each(["modern", "legacy"] as const)(
  "the reminders server, for a %s client at the same address",
  (era) =>
  {
    it("lists the same tools, each input closed to what it does not name", async () =>
    {
      const client = await connectOf(era);
      try
      {
        const { tools } = await client.listTools();
        expect(tools.map((item) => item.name).sort()).toEqual([
          "accept_proposals",
          "complete_reminder",
          "delete_reminder",
          "delete_routine",
          "discard_proposals",
          "find_reminders",
          "find_routines",
          "insist_again",
          "offer_reminder",
          "pause_routine",
          "propose_reminder",
          "resume_routine",
          "run_routine_now",
          "save_reminder",
          "save_routine",
        ]);
        for (const item of tools) expect(item.inputSchema).toMatchObject({ additionalProperties: false });
      }
      finally
      {
        await client.close();
      }
    });

    it("answers a call with the same result, and keeps the text of an error", async () =>
    {
      const client = await connectOf(era);
      try
      {
        const saved = await client.callTool({
          name: "save_reminder",
          arguments: { newListName: "Casa", title: "Comprar pão" },
        });
        expect(SavedSchema.parse(saved.structuredContent).reminder?.title).toBe("Comprar pão");
        const refused = await client.callTool({
          name: "complete_reminder",
          arguments: { reminderId: "not-an-id" },
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).not.toBe("[]");
      }
      finally
      {
        await client.close();
      }
    });

    it("refuses an unknown tool as invalid params", async () =>
    {
      const client = await connectOf(era);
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
      await expect(connectOf(era, false)).rejects.toMatchObject({ status: 401 });
    });
  },
);
