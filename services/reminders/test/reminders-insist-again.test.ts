import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  appAPerson,
  type Caller,
  connect,
  type McpHarness,
  startHarness,
  tool,
} from "./support/mcp-harness.ts";

const SavedSchema = z.object({ saved: z.boolean(), reminder: z.object({ id: z.uuid() }).optional() });
const CompletedSchema = z.object({ completed: z.boolean() });
const InsistedSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("MOVED") }),
  z.object({ status: z.literal("REFUSED"), code: z.string() }),
]);

let harness: McpHarness;
beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

const group: Caller = {
  access: appAPerson.access,
  headers: { "x-jarvix-tenant": "t-1", "x-jarvix-person": "person-1", "x-jarvix-group": "group-1" },
};

const save = async (caller: Caller, title: string, extra: Record<string, unknown> = {}): Promise<string> =>
  (await tool(harness, caller, "save_reminder", { newListName: "Casa", title, ...extra }, SavedSchema))
    .reminder?.id
    ?? "";
const insist = (caller: Caller, reminderId: string, at: string) =>
  tool(harness, caller, "insist_again", { reminderId, at }, InsistedSchema);

it("moves the waiting repetition to the moment the model chose, in the caller's time zone", async () =>
{
  const id = await save(appAPerson, "Tomar remédio");
  expect(await insist(appAPerson, id, "2026-12-24T21:30")).toEqual({ status: "MOVED" });
  expect(harness.store.insisted.get(id)).toBe("2026-12-24T21:30");
});

it("refuses a moment that is now or past, and a Reminder with no repetition waiting", async () =>
{
  const id = await save(appAPerson, "Pagar a conta");
  expect(await insist(appAPerson, id, "2026-12-24T09:00")).toEqual({
    status: "REFUSED",
    code: "NOT_IN_THE_FUTURE",
  });
  expect(await insist(appAPerson, id, "2026-12-23T09:00")).toEqual({
    status: "REFUSED",
    code: "NOT_IN_THE_FUTURE",
  });
  harness.store.moveInsistence = false;
  try
  {
    expect(await insist(appAPerson, id, "2026-12-25T09:00")).toEqual({
      status: "REFUSED",
      code: "NOTHING_WAITING",
    });
  }
  finally
  {
    harness.store.moveInsistence = true;
  }
});

it("takes a moment from 15 minutes to 7 days ahead, and moves nothing for any other", async () =>
{
  const id = await save(appAPerson, "Beber água");
  // It is 09:00 of 2026-12-24 for the caller.
  const refused = [
    ["2026-12-24T08:59", "NOT_IN_THE_FUTURE"],
    ["2026-12-24T09:03", "TOO_SOON"],
    ["2026-12-24T09:14", "TOO_SOON"],
    ["2026-12-31T09:01", "TOO_FAR"],
    ["2027-01-01T09:00", "TOO_FAR"],
  ] as const;
  for (const [at, code] of refused)
  {
    expect(await insist(appAPerson, id, at)).toEqual({ status: "REFUSED", code });
  }
  const client = await connect(harness, appAPerson);
  try
  {
    for (const at of [
      "amanhã cedo",
      "2026-13-45T99:99",
      "2026-12-25T09:00Z",
      "2026-12-25T09:00-03:00",
      "",
      15,
      null,
    ])
    {
      const result = await client.callTool({ name: "insist_again", arguments: { reminderId: id, at } });
      expect(result.isError).toBe(true);
    }
  }
  finally
  {
    await client.close();
  }
  // Nothing was moved, so the repetition the sweep left for the next day stays.
  expect(harness.store.insisted.has(id)).toBe(false);
  for (const at of ["2026-12-24T09:15", "2026-12-24T09:20", "2026-12-30T09:00", "2026-12-31T09:00"])
  {
    expect(await insist(appAPerson, id, at)).toEqual({ status: "MOVED" });
    expect(harness.store.insisted.get(id)).toBe(at);
  }
});

it("refuses a completed Reminder and one that does not exist", async () =>
{
  const id = await save(appAPerson, "Ligar para a mãe");
  await tool(harness, appAPerson, "complete_reminder", { reminderId: id }, CompletedSchema);
  expect(await insist(appAPerson, id, "2026-12-25T09:00")).toEqual({
    status: "REFUSED",
    code: "REMINDER_UNAVAILABLE",
  });
  expect(await insist(appAPerson, randomUUID(), "2026-12-25T09:00")).toEqual({
    status: "REFUSED",
    code: "REMINDER_UNAVAILABLE",
  });
});

it("refuses a Reminder assigned to someone else, as complete_reminder does not let the caller act on it", async () =>
{
  const id = await save(group, "Levar o lixo", { assigneeId: "person-2" });
  expect(await insist(group, id, "2026-12-25T09:00")).toEqual({ status: "REFUSED", code: "NOT_YOURS" });
});
