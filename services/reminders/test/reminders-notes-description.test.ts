import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { appAPerson, connect, type McpHarness, startHarness, tool } from "./support/mcp-harness.ts";

let harness: McpHarness;

beforeAll(async () =>
{
  harness = await startHarness();
});

afterAll(async () =>
{
  await harness.close();
});

const SavedSchema = z.object({
  saved: z.boolean(),
  reminder: z.object({ id: z.uuid(), notes: z.string().optional() }).optional(),
});
const FoundSchema = z.object({
  reminders: z.array(z.object({ id: z.uuid(), notes: z.string().optional() })),
});

async function descriptionOf(name: string): Promise<string>
{
  const client = await connect(harness, appAPerson);
  try
  {
    const { tools } = await client.listTools();
    return tools.find((item) => item.name === name)?.description ?? "";
  }
  finally
  {
    await client.close();
  }
}

it("tells the model to keep a detail the person gives or corrects in the Reminder's notes, in the same turn", async () =>
{
  const description = await descriptionOf("save_reminder");
  expect(description).toContain("gives or corrects a detail");
  expect(description).toContain("keep the detail in its notes");
  expect(description).toContain("does not ask again");
});

it("tells the model that notes are sent whole: the old text with the detail added or corrected", async () =>
{
  const client = await connect(harness, appAPerson);
  try
  {
    const { tools } = await client.listTools();
    const save = tools.find((item) => item.name === "save_reminder");
    expect(JSON.stringify(save?.inputSchema)).toContain("send the whole text it should have now");
  }
  finally
  {
    await client.close();
  }
});

it("replaces the notes of a Reminder with the corrected text, by its id, and the next read has it", async () =>
{
  const created = await tool(harness, appAPerson, "save_reminder", {
    newListName: "Trabalho",
    title: "Pedir orçamento",
    notes: "Troca da fechadura da porta da frente",
  }, SavedSchema);
  const id = created.reminder?.id ?? "";
  expect(id).not.toBe("");
  const corrected = await tool(harness, appAPerson, "save_reminder", {
    reminderId: id,
    notes: "Troca da fechadura da porta dos fundos, com chave extra",
  }, SavedSchema);
  expect(corrected.reminder?.notes).toBe("Troca da fechadura da porta dos fundos, com chave extra");
  const found = await tool(
    harness,
    appAPerson,
    "find_reminders",
    { status: "OPEN", text: "fechadura" },
    FoundSchema,
  );
  expect(found.reminders.map((item) => item.notes)).toEqual([
    "Troca da fechadura da porta dos fundos, com chave extra",
  ]);
});
