import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  appAGroup,
  appAPerson,
  appBSameIds,
  type Caller,
  type McpHarness,
  startHarness,
  throughRuntime,
  tool as callTool,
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

const ReminderListSchema = z.object({ reminders: z.array(z.object({ id: z.uuid(), title: z.string() })) });
const SavedSchema = z.object({
  saved: z.boolean(),
  reminder: z.object({ id: z.uuid(), title: z.string() }).optional(),
  list: z.object({ id: z.uuid() }).optional(),
  reason: z.string().optional(),
  refused: z.string().optional(),
});
const DeletedSchema = z.object({ deleted: z.boolean(), refused: z.string().optional() });
const CompletedSchema = z.object({ completed: z.boolean(), refused: z.string().optional() });
const OfferedSchema = z.object({ offered: z.boolean(), refused: z.string().optional() });

function tool<Schema extends z.ZodType>(
  caller: Caller,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  return callTool(harness, caller, name, input, schema);
}

const save = (caller: Caller, input: Record<string, unknown>) =>
  tool(caller, "save_reminder", { newListName: "Casa", ...input }, SavedSchema);
const find = (caller: Caller) => tool(caller, "find_reminders", { status: "OPEN" }, ReminderListSchema);

it("reads the same rows in a direct call and through the Runtime", async () =>
{
  const saved = await save(appAPerson, { title: "Pagar o condomínio" });
  expect(saved.saved).toBe(true);
  const direct = await find(appAPerson);
  const through = await find(throughRuntime);
  expect(direct.reminders.map((item) => item.title)).toEqual(["Pagar o condomínio"]);
  expect(through).toEqual(direct);
});

it("never returns another application's data, even with the same tenant and person ids", async () =>
{
  const own = (await find(appAPerson)).reminders[0];
  if (own === undefined) throw new Error("The reminder is missing");
  expect((await find(appBSameIds)).reminders).toEqual([]);
  expect(await tool(appBSameIds, "complete_reminder", { reminderId: own.id }, CompletedSchema)).toMatchObject(
    {
      completed: false,
    },
  );
  expect(
    await tool(appBSameIds, "delete_reminder", { reminderId: own.id }, DeletedSchema),
  )
    .toMatchObject({ deleted: false });
  expect((await find(appAPerson)).reminders).toHaveLength(1);
});

it("completes the reminder whose id it was given, whatever else changed since it was read", async () =>
{
  const other = await save(appAPerson, { title: "Comprar pão" });
  const found = (await find(appAPerson)).reminders;
  const target = found.find((item) => item.title === "Comprar pão");
  if (target === undefined) throw new Error("The reminder is missing");
  // Another reminder appears and one before it goes away between the read and the complete.
  await save(appAPerson, { title: "Outra coisa" });
  const first = found.find((item) => item.title === "Pagar o condomínio");
  if (first !== undefined)
  {
    await tool(appAPerson, "delete_reminder", { reminderId: first.id }, DeletedSchema);
  }
  expect(await tool(appAPerson, "complete_reminder", { reminderId: target.id }, CompletedSchema))
    .toMatchObject({
      completed: true,
    });
  const open = (await find(appAPerson)).reminders.map((item) => item.title);
  expect(open).toContain("Outra coisa");
  expect(open).not.toContain("Comprar pão");
  expect(other.reminder?.id).toBe(target.id);
});

it("keeps a group's lists apart from the person's own, and runs shape nothing", async () =>
{
  await save(appAGroup, { title: "Do grupo" });
  expect((await find(appAGroup)).reminders.map((item) => item.title)).toEqual(["Do grupo"]);
  expect((await find(appAPerson)).reminders.map((item) => item.title)).not.toContain("Do grupo");
  // The run is information: a call through the Runtime for a capture run deletes as well as any other.
  const mine = (await find(throughRuntime)).reminders[0];
  if (mine === undefined) throw new Error("The reminder is missing");
  expect(
    await tool(throughRuntime, "delete_reminder", { reminderId: mine.id }, DeletedSchema),
  )
    .toMatchObject({ deleted: true });
});

it("refuses a call on nobody's behalf, and an alert that is already past", async () =>
{
  const nobody: Caller = { access: "access-of-app-a", headers: { "x-jarvix-tenant": "t-1" } };
  expect(await save(nobody, { title: "Sem pessoa" })).toMatchObject({ saved: false });
  const past = await save(appAPerson, {
    title: "Passado",
    dueDate: "2026-12-01",
    dueTime: "09:00",
    alerts: [{ kind: "AT", at: "2026-12-01T09:00", insistUntilConfirmed: false }],
  });
  expect(past).toMatchObject({ saved: false, reason: "NOT_IN_THE_FUTURE" });
});

it("returns at most 50 open reminders and logs the cut and each size, never the text", async () =>
{
  const crowded: Caller = {
    access: "access-of-app-a",
    headers: { "x-jarvix-tenant": "t-crowded", "x-jarvix-person": "person-9" },
  };
  for (let index = 0; index < 52; index += 1) await save(crowded, { title: `Item ${String(index)}` });
  harness.logged.length = 0;
  expect((await find(crowded)).reminders).toHaveLength(50);
  const found = harness.logged.find((entry) => entry.tool === "find_reminders");
  expect(found).toMatchObject({ tool: "find_reminders", limited: 50 });
  expect(found?.bytes).toBeGreaterThan(0);
  expect(JSON.stringify(harness.logged)).not.toContain("Item");
});

it("offers a pending item only for a group member's input", async () =>
{
  const offer = {
    sourceMessageId: "message-1",
    title: "Voltar ao lead",
    status: null,
    listName: "Pendências",
  };
  expect(await tool(appAPerson, "offer_reminder", offer, OfferedSchema)).toMatchObject({ offered: false });
  expect(await tool(appAGroup, "offer_reminder", offer, OfferedSchema)).toEqual({ offered: true });
  expect(harness.store.offers).toEqual([{
    senderId: "person-1",
    groupId: "group-1",
    sourceMessageId: "message-1",
    title: "Voltar ao lead",
    status: null,
    listName: "Pendências",
  }]);
});
