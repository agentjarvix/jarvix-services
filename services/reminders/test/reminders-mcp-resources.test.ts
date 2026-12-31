import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  appAGroup,
  appAPerson,
  appBSameIds,
  connect,
  type McpHarness,
  startHarness,
  throughRuntime,
  tool,
} from "./support/mcp-harness.ts";

let harness: McpHarness;

beforeAll(async () =>
{
  harness = await startHarness();
});

afterAll(async () =>
{
  await harness.close();
});

const SavedSchema = z.object({ saved: z.boolean(), reminder: z.object({ id: z.uuid() }).optional() });
const CompletedSchema = z.object({ completed: z.boolean() });
const ItemsSchema = z.object({
  items: z.array(z.object({ id: z.uuid(), title: z.string() })),
  truncated: z.boolean().optional(),
});
const ListsSchema = z.object({ lists: z.array(z.object({ id: z.uuid(), name: z.string() })) });
const FindSchema = z.object({ reminders: z.array(z.object({ id: z.uuid(), title: z.string() })) });

/** The text of a resource's first content. */
function textOf(contents: readonly object[]): string
{
  const first = contents[0];
  if (first === undefined || !("text" in first) || typeof first.text !== "string")
  {
    throw new Error("The resource has no text");
  }
  return first.text;
}

async function readResource<Schema extends z.ZodType>(
  caller: typeof appAPerson,
  uri: string,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = await connect(harness, caller);
  try
  {
    const result = await client.readResource({ uri });
    return schema.parse(JSON.parse(textOf(result.contents)));
  }
  finally
  {
    await client.close();
  }
}

const save = (caller: typeof appAPerson, title: string) =>
  tool(harness, caller, "save_reminder", { newListName: "Casa", title }, SavedSchema);

it("lists the three resources for the capture run, as JSON, with the same access as a tool call", async () =>
{
  const client = await connect(harness, throughRuntime);
  try
  {
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      "reminders://lists",
      "reminders://open_items",
      "reminders://proposed_items",
    ]);
    for (const resource of resources)
    {
      expect(resource.mimeType).toBe("application/json");
      expect(resource._meta).toEqual({ "jarvix/runs": ["CAPTURE"] });
    }
  }
  finally
  {
    await client.close();
  }
});

it("reads the caller's open reminders and lists, and only theirs", async () =>
{
  await save(appAPerson, "Pagar o condomínio");
  await save(appAGroup, "Do grupo");
  const personal = await readResource(appAPerson, "reminders://open_items", ItemsSchema);
  expect(personal.items.map((item) => item.title)).toEqual(["Pagar o condomínio"]);
  expect(
    (await readResource(appAGroup, "reminders://open_items", ItemsSchema)).items.map((item) => item.title),
  )
    .toEqual(["Do grupo"]);
  expect((await readResource(throughRuntime, "reminders://open_items", ItemsSchema)).items).toEqual(
    personal.items,
  );
  expect((await readResource(appBSameIds, "reminders://open_items", ItemsSchema)).items).toEqual([]);
  expect((await readResource(appAPerson, "reminders://lists", ListsSchema)).lists.map((list) => list.name))
    .toEqual(["Casa"]);
  expect((await readResource(appBSameIds, "reminders://lists", ListsSchema)).lists).toEqual([]);
});

it("completes the item whose id was read even when the items changed between the read and the complete", async () =>
{
  const read = await readResource(appAPerson, "reminders://open_items", ItemsSchema);
  const target = read.items.find((item) => item.title === "Pagar o condomínio");
  if (target === undefined) throw new Error("The item is missing");
  // Between the read and the complete, another item appears first and the item's own text changes.
  await save(appAPerson, "Um novo item");
  await tool(harness, appAPerson, "save_reminder", {
    reminderId: target.id,
    title: "Pagar o condomínio de dezembro",
  }, SavedSchema);
  expect(await tool(harness, appAPerson, "complete_reminder", { reminderId: target.id }, CompletedSchema))
    .toEqual({ completed: true });
  const open = (await tool(harness, appAPerson, "find_reminders", { status: "OPEN" }, FindSchema)).reminders;
  expect(open.map((item) => item.title)).toEqual(["Um novo item"]);
});

it("keeps what it reads within 32,000 characters and marks it when it cut", async () =>
{
  const crowded = {
    access: "access-of-app-a",
    headers: { "x-jarvix-tenant": "t-big", "x-jarvix-person": "person-9" },
  };
  const long = "x".repeat(2000);
  for (let index = 0; index < 30; index += 1) await save(crowded, `${String(index)} ${long}`);
  const client = await connect(harness, crowded);
  try
  {
    const result = await client.readResource({ uri: "reminders://open_items" });
    const text = textOf(result.contents);
    expect(text.length).toBeLessThanOrEqual(32_000);
    expect(ItemsSchema.parse(JSON.parse(text)).truncated).toBe(true);
  }
  finally
  {
    await client.close();
  }
});
