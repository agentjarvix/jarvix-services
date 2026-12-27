import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { appAPerson, type Caller, type McpHarness, startHarness, tool } from "./support/mcp-harness.ts";

const SavedSchema = z.object({ saved: z.boolean(), reminder: z.object({ id: z.uuid() }).optional() });
const CompletedSchema = z.object({ completed: z.array(z.uuid()) });
const ChangedSchema = z.object({ changed: z.array(z.uuid()), refused: z.string().optional() });
const LinkedSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("LINKED") }),
  z.object({ status: z.literal("REFUSED"), code: z.string() }),
]);
const FoundSchema = z.object({
  reminders: z.array(z.object({
    title: z.string(),
    caseId: z.uuid().optional(),
    caseOpen: z.literal(true).optional(),
    workReference: z.string().optional(),
    completedAt: z.string().optional(),
  })),
});

let harness: McpHarness;
beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

const otherPerson: Caller = {
  access: appAPerson.access,
  headers: { "x-jarvix-tenant": "t-1", "x-jarvix-person": "person-2" },
};

const save = async (caller: Caller, title: string): Promise<string> =>
  (await tool(harness, caller, "save_reminder", { newListName: "Casa", title }, SavedSchema)).reminder?.id
    ?? "";
const titled = async (caller: Caller, title: string) =>
  (await tool(harness, caller, "find_reminders", { status: "ALL" }, FoundSchema)).reminders
    .find((item) => item.title === title);
const link = (caller: Caller, reminderId: string, caseId: string) =>
  tool(harness, caller, "link_work_reminder", { reminderId, caseId }, LinkedSchema);
const setOpen = (caller: Caller, caseId: string, open: boolean) =>
  tool(harness, caller, "set_work_reminders_open", { caseId, open }, ChangedSchema);
const resolve = (caller: Caller, caseId: string) =>
  tool(harness, caller, "complete_work_reminders", { reminderId: null, caseId }, CompletedSchema);

it("gives an open Reminder workReference reminder:<id>, and none once it is completed", async () =>
{
  const caseId = randomUUID();
  const id = await save(appAPerson, "Para o trabalho");
  expect((await titled(appAPerson, "Para o trabalho"))?.workReference).toBe(`reminder:${id}`);
  await link(appAPerson, id, caseId);
  await resolve(appAPerson, caseId);
  expect((await titled(appAPerson, "Para o trabalho"))?.workReference).toBeUndefined();
});

it("links the work as going on, and a resolved work completes the Reminder and clears caseOpen", async () =>
{
  const caseId = randomUUID();
  const id = await save(appAPerson, "Com trabalho");
  expect((await titled(appAPerson, "Com trabalho"))?.caseOpen).toBeUndefined();
  expect(await link(appAPerson, id, caseId)).toEqual({ status: "LINKED" });
  expect(await titled(appAPerson, "Com trabalho")).toMatchObject({ caseId, caseOpen: true });
  expect(await resolve(appAPerson, caseId)).toEqual({ completed: [id] });
  const done = await titled(appAPerson, "Com trabalho");
  expect(done?.completedAt).toBeDefined();
  expect(done?.caseOpen).toBeUndefined();
});

it("keeps the link and the Reminder open when the work closes unresolved, and shows it again when it reopens", async () =>
{
  const caseId = randomUUID();
  const id = await save(appAPerson, "Fecha e reabre");
  await link(appAPerson, id, caseId);
  expect(await setOpen(appAPerson, caseId, false)).toEqual({ changed: [id] });
  const closed = await titled(appAPerson, "Fecha e reabre");
  expect(closed).toMatchObject({ caseId });
  expect(closed?.completedAt).toBeUndefined();
  expect(closed?.caseOpen).toBeUndefined();
  expect(await setOpen(appAPerson, caseId, true)).toEqual({ changed: [id] });
  expect((await titled(appAPerson, "Fecha e reabre"))?.caseOpen).toBe(true);
  expect(await resolve(appAPerson, caseId)).toEqual({ completed: [id] });
});

it("completes nothing when the work merged into another, and resolving the other work leaves it", async () =>
{
  const merged = randomUUID();
  const id = await save(appAPerson, "Juntado");
  await link(appAPerson, id, merged);
  await setOpen(appAPerson, merged, false);
  expect(await resolve(appAPerson, randomUUID())).toEqual({ completed: [] });
  const item = await titled(appAPerson, "Juntado");
  expect(item?.completedAt).toBeUndefined();
  expect(item?.caseOpen).toBeUndefined();
});

it("changes nothing when a call repeats", async () =>
{
  const caseId = randomUUID();
  const id = await save(appAPerson, "Repetido");
  await link(appAPerson, id, caseId);
  expect(await link(appAPerson, id, caseId)).toEqual({ status: "LINKED" });
  expect(await setOpen(appAPerson, caseId, true)).toEqual({ changed: [] });
  expect(await setOpen(appAPerson, caseId, false)).toEqual({ changed: [id] });
  expect(await setOpen(appAPerson, caseId, false)).toEqual({ changed: [] });
});

it("touches nothing of another owner", async () =>
{
  const caseId = randomUUID();
  const theirs = await save(otherPerson, "Deles");
  expect(await link(appAPerson, theirs, caseId)).toEqual({ status: "REFUSED", code: "REMINDER_UNAVAILABLE" });
  await link(otherPerson, theirs, caseId);
  expect(await setOpen(appAPerson, caseId, false)).toEqual({ changed: [] });
  expect(await resolve(appAPerson, caseId)).toEqual({ completed: [] });
  expect((await titled(otherPerson, "Deles"))?.caseOpen).toBe(true);
});

it("refuses to link a Reminder that has another work, and one that is completed", async () =>
{
  const id = await save(appAPerson, "Já ligado");
  await link(appAPerson, id, randomUUID());
  const second = await link(appAPerson, id, randomUUID());
  expect(second).toEqual({ status: "REFUSED", code: "LINKED_TO_ANOTHER_WORK" });
  const caseId = randomUUID();
  const done = await save(appAPerson, "Concluído");
  await link(appAPerson, done, caseId);
  await resolve(appAPerson, caseId);
  expect(await link(appAPerson, done, randomUUID())).toEqual({
    status: "REFUSED",
    code: "REMINDER_UNAVAILABLE",
  });
  expect(await link(appAPerson, randomUUID(), randomUUID())).toEqual({
    status: "REFUSED",
    code: "REMINDER_UNAVAILABLE",
  });
});

it("links again a Reminder whose earlier work ended, and the earlier work reopening does not take it back", async () =>
{
  const first = randomUUID();
  const second = randomUUID();
  const id = await save(appAPerson, "Segunda vez");
  await link(appAPerson, id, first);
  await setOpen(appAPerson, first, false);
  expect(await link(appAPerson, id, second)).toEqual({ status: "LINKED" });
  expect(await titled(appAPerson, "Segunda vez")).toMatchObject({ caseId: second, caseOpen: true });
  expect(await setOpen(appAPerson, first, true)).toEqual({ changed: [] });
  expect(await resolve(appAPerson, second)).toEqual({ completed: [id] });
});
