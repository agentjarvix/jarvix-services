import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { appAPerson, type Caller, type McpHarness, startHarness, tool } from "./support/mcp-harness.ts";

const SavedSchema = z.object({ saved: z.boolean(), reminder: z.object({ id: z.uuid() }).optional() });
const LinkedSchema = z.object({ status: z.string() });
const WorkSchema = z.object({ completed: z.array(z.uuid()), refused: z.string().optional() });
const FindSchema = z.object({
  reminders: z.array(
    z.object({ title: z.string(), dueDate: z.string().optional(), completedAt: z.string().optional() }),
  ),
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

const save = (caller: Caller, content: Record<string, unknown>) =>
  tool(harness, caller, "save_reminder", { newListName: "Casa", ...content }, SavedSchema);
type WorkEnded = { readonly reminderId: string | null; readonly caseId: string | null; };
const linkTo = async (caller: Caller, reminderId: string | undefined, caseId: string) =>
  tool(
    harness,
    caller,
    "link_work_reminder",
    { reminderId: reminderId ?? "", caseId },
    LinkedSchema,
  );
const complete = (caller: Caller, input: WorkEnded) =>
  tool(harness, caller, "complete_work_reminders", input, WorkSchema);
const all = async (caller: Caller) =>
  (await tool(harness, caller, "find_reminders", { status: "ALL" }, FindSchema)).reminders;

it("completes the one Reminder of a delegation that ended, once, and only the occurrence of a recurring one", async () =>
{
  const recurring = await save(appAPerson, {
    title: "Óleo",
    dueDate: "2999-01-10",
    recurrence: { frequency: "DAILY", interval: 3 },
  });
  const id = recurring.reminder?.id ?? "";
  expect(await complete(appAPerson, { reminderId: id, caseId: null })).toEqual({ completed: [id] });
  expect(
    (await all(appAPerson)).filter((item) => item.title === "Óleo").map((item) => [
      item.dueDate,
      item.completedAt !== undefined,
    ]).sort(),
  ).toEqual([["2999-01-10", true], ["2999-01-13", false]]);
  expect(await complete(appAPerson, { reminderId: id, caseId: null })).toEqual({ completed: [] });
  expect((await all(appAPerson)).filter((item) => item.title === "Óleo")).toHaveLength(2);
});

it("completes every open Reminder of a case that ended, and none of another case or of no case", async () =>
{
  const caseId = randomUUID();
  const first = await save(appAPerson, { title: "Do the first" });
  const second = await save(appAPerson, { title: "Do the second" });
  const another = await save(appAPerson, { title: "Another case" });
  await linkTo(appAPerson, first.reminder?.id, caseId);
  await linkTo(appAPerson, second.reminder?.id, caseId);
  await linkTo(appAPerson, another.reminder?.id, randomUUID());
  await save(appAPerson, { title: "No case" });
  const result = await complete(appAPerson, { reminderId: null, caseId });
  expect([...result.completed].sort()).toEqual([first.reminder?.id ?? "", second.reminder?.id ?? ""].sort());
  const open = (await all(appAPerson)).filter((item) =>
    item.completedAt === undefined && item.title !== "Óleo"
  ).map((item) => item.title);
  expect(open.sort()).toEqual(["Another case", "No case"]);
});

it("skips a Reminder of another person, by id and by case, and completes it for no one", async () =>
{
  const caseId = randomUUID();
  const theirs = await save(otherPerson, { title: "Theirs" });
  await linkTo(otherPerson, theirs.reminder?.id, caseId);
  expect(await complete(appAPerson, { reminderId: theirs.reminder?.id ?? "", caseId: null })).toEqual({
    completed: [],
  });
  expect(await complete(appAPerson, { reminderId: null, caseId })).toEqual({ completed: [] });
  expect((await all(otherPerson)).find((item) => item.title === "Theirs")?.completedAt).toBeUndefined();
});

it("logs the ids a work's end completed, and nothing of their content", async () =>
{
  const caseId = randomUUID();
  const linked = await save(appAPerson, { title: "Secret title" });
  await linkTo(appAPerson, linked.reminder?.id, caseId);
  await complete(appAPerson, { reminderId: null, caseId });
  const line = harness.logged.filter((entry) => entry.tool === "complete_work_reminders").at(-1);
  expect(line?.completed).toEqual([linked.reminder?.id]);
  expect(JSON.stringify(line)).not.toContain("Secret title");
});

it("never lets a save name the work of a Reminder: the model's caseId is refused, and a link already there stays", async () =>
{
  await expect(save(appAPerson, { title: "Own case", caseId: randomUUID() })).rejects.toThrow();
  const caseId = randomUUID();
  const saved = await save(appAPerson, { title: "Linked later" });
  await linkTo(appAPerson, saved.reminder?.id, caseId);
  await tool(
    harness,
    appAPerson,
    "save_reminder",
    { reminderId: saved.reminder?.id, notes: "changed" },
    SavedSchema,
  );
  expect(await complete(appAPerson, { reminderId: null, caseId })).toEqual({
    completed: [saved.reminder?.id],
  });
});

it("refuses both ids given and neither given, as the schema does", async () =>
{
  for (
    const input of [{ reminderId: randomUUID(), caseId: randomUUID() }, { reminderId: null, caseId: null }]
  )
  {
    await expect(complete(appAPerson, input)).rejects.toThrow();
  }
});

const FiredSchema = z.object({
  fired: z.array(z.object({ title: z.string() })),
  refused: z.string().optional(),
});

function inGroup(agent: string, person: boolean): Caller
{
  return {
    access: "access-of-app-a",
    headers: {
      "x-jarvix-tenant": agent,
      ...(person ? { "x-jarvix-person": "person-1" } : {}),
      "x-jarvix-group": "group-1",
      "x-jarvix-group-members": "person-1,person-2",
    },
  };
}

it("completes the open Reminders of a group's case for a call that names only the group", async () =>
{
  const agent = `t-${randomUUID()}`;
  const caseId = randomUUID();
  const member = inGroup(agent, true);
  const groupOnly = inGroup(agent, false);
  const first = await save(member, { title: "Of the group" });
  await linkTo(member, first.reminder?.id, caseId);
  expect(await complete(groupOnly, { reminderId: null, caseId })).toEqual({
    completed: [first.reminder?.id ?? ""],
  });
  expect(await complete(groupOnly, { reminderId: null, caseId })).toEqual({ completed: [] });
});

it("fires the group's waiting alerts for the other members when the call names only the group, and refuses a group alone on the model's path", async () =>
{
  const agent = `t-${randomUUID()}`;
  const alert = {
    reminderId: randomUUID(),
    alertIndex: 0,
    title: "Falar",
    targetName: "Ana",
    noticeId: randomUUID(),
  };
  harness.store.members.set(
    JSON.stringify([JSON.stringify(["app-a", `customer-of-${agent}`, agent]), "group-1"]),
    [
      "person-1",
      "person-2",
    ],
  );
  harness.store.waitingTalk.push({ recipientId: "person-2", personId: "person-1", alert });
  const talked = { talkedPersonId: "person-1", talkedProviderId: null };
  expect(await tool(harness, inGroup(agent, false), "fire_talk_alerts", talked, FiredSchema)).toEqual({
    fired: [{ title: "Falar" }],
  });
  expect(
    (await tool(harness, inGroup(agent, false), "find_reminders", { status: "ALL" }, FiredSchema.partial()))
      .refused,
  ).toEqual(expect.any(String));
});
