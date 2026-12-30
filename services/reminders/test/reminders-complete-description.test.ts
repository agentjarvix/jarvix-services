import { afterAll, beforeAll, expect, it } from "vitest";
import { appAPerson, connect, type McpHarness, startHarness } from "./support/mcp-harness.ts";

let harness: McpHarness;

beforeAll(async () =>
{
  harness = await startHarness();
});

afterAll(async () =>
{
  await harness.close();
});

/** What the model is shown for each tool: it picks `complete_reminder` from this text alone. */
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

it.each([
  "feito",
  "comprei",
  "já fiz",
  "já resolvi isso",
  "pode tirar da lista",
])("tells the model that \"%s\" completes a Reminder, not only \"feito\" and \"comprei\"", async (phrase) =>
{
  expect(await descriptionOf("complete_reminder")).toContain(`"${phrase}"`);
});

it("tells the model to complete in the same turn, also in answer to an alert, and how to find the id", async () =>
{
  const description = await descriptionOf("complete_reminder");
  expect(description).toContain("answers an alert");
  expect(description).toContain("same turn");
  expect(description).toContain("If you do not have the id, call find_reminders first");
});
