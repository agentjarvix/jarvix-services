import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  type Caller,
  fixedNow,
  type McpHarness,
  startHarness,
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

/** A person of an application with a tenant of their own, so no test reads another's reminders. */
function person(headers: Record<string, string> = {}): Caller
{
  return {
    access: "access-of-app-a",
    headers: { "x-jarvix-tenant": `t-${randomUUID()}`, "x-jarvix-person": "person-1", ...headers },
  };
}

const ReminderSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  list: z.string(),
  listId: z.uuid(),
  owner: z.string(),
  section: z.string().optional(),
  notes: z.string().optional(),
  dueDate: z.string().optional(),
  dueTime: z.string().optional(),
  alerts: z.array(z.object({
    kind: z.string(),
    whenTalkingTo: z.string().optional(),
    insistUntilConfirmed: z.boolean(),
  })).optional(),
  recurrence: z.object({ frequency: z.string() }).optional(),
  dailySummary: z.boolean().optional(),
  assigneeId: z.string().optional(),
  alertsInPrivate: z.boolean().optional(),
  caseId: z.string().optional(),
  completedAt: z.string().optional(),
});
const SavedSchema = z.object({
  saved: z.boolean(),
  reminder: ReminderSchema.optional(),
  list: z.object({ id: z.uuid(), name: z.string() }).optional(),
  notified: z.boolean().optional(),
  reason: z.string().optional(),
  refused: z.string().optional(),
});
const CompletedSchema = z.object({
  completed: z.boolean(),
  nextDueDate: z.string().optional(),
  refused: z.string().optional(),
});
const DeletedSchema = z.object({ deleted: z.boolean(), refused: z.string().optional() });
const FoundSchema = z.object({ reminders: z.array(ReminderSchema) });
const AskedSchema = z.object({ proposals: z.array(z.object({ reminderId: z.uuid() })) });
const AcceptedSchema = z.object({
  accepted: z.array(z.object({ id: z.uuid() })),
  notWaiting: z.array(z.uuid()),
});
const OfferedSchema = z.object({ offered: z.boolean(), refused: z.string().optional() });

const FiredSchema = z.object({
  fired: z.array(z.object({
    reminderId: z.uuid(),
    alertIndex: z.number(),
    title: z.string(),
    targetName: z.string(),
    noticeId: z.uuid(),
  })),
  refused: z.string().optional(),
});

const call = <Schema extends z.ZodType>(
  caller: Caller,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>> => callTool(harness, caller, name, input, schema);
const save = (caller: Caller, input: Record<string, unknown>) =>
  call(caller, "save_reminder", { newListName: "Casa", ...input }, SavedSchema);
/** A task heard in the group, proposed: its id. */
const propose = async (caller: Caller, title: string): Promise<string> =>
  (await call(caller, "propose_reminder", { newListName: "Tarefas", title }, SavedSchema)).reminder?.id ?? "";
const find = (caller: Caller, status = "OPEN") => call(caller, "find_reminders", { status }, FoundSchema);

it("creates a list when a request needs one, names it once whatever its letters, and creates a list asked for alone with no Reminder (REM-003)", async () =>
{
  const caller = person();
  const alone = await call(caller, "save_reminder", { newListName: "Carro" }, SavedSchema);
  expect(alone).toMatchObject({ saved: true, list: { name: "Carro" } });
  expect(alone.reminder).toBeUndefined();
  expect((await find(caller)).reminders).toEqual([]);
  const first = await save(caller, { newListName: "carro", title: "Trocar o óleo" });
  expect(first.reminder?.listId).toBe(alone.list?.id);
  expect(first.reminder?.list).toBe("Carro");
  const sectioned = await save(caller, { newListName: "CARRO", title: "Pneus", section: "Oficina" });
  expect(sectioned.reminder).toMatchObject({ listId: alone.list?.id, section: "Oficina" });
});

it("refuses a list by its id and a new list in the same call, a list that is not the caller's, and a new Reminder with no title (REM-003)", async () =>
{
  const caller = person();
  const list = await call(caller, "save_reminder", { newListName: "Casa" }, SavedSchema);
  expect(
    await call(
      caller,
      "save_reminder",
      { listId: list.list?.id, newListName: "Outra", title: "x" },
      SavedSchema,
    ),
  )
    .toMatchObject({ saved: false });
  expect(await call(caller, "save_reminder", { listId: randomUUID(), title: "x" }, SavedSchema))
    .toMatchObject({ saved: false });
  expect(await call(caller, "save_reminder", { listId: list.list?.id }, SavedSchema)).toMatchObject({
    saved: false,
  });
});

it("keeps a subtask only under a Reminder of the caller, and an assignee as given (REM-004, REM-043)", async () =>
{
  const caller = person({ "x-jarvix-group": "group-1" });
  const parent = await save(caller, { title: "Mudança" });
  const sub = await call(
    caller,
    "save_reminder",
    {
      listId: parent.reminder?.listId,
      title: "Caixas",
      parentId: parent.reminder?.id,
      assigneeId: "person-2",
    },
    SavedSchema,
  );
  expect(sub.reminder).toMatchObject({ assigneeId: "person-2" });
  expect(sub.reminder?.caseId).toBeUndefined();
  expect(
    await call(caller, "save_reminder", {
      listId: parent.reminder?.listId,
      title: "Órfã",
      parentId: randomUUID(),
    }, SavedSchema),
  )
    .toMatchObject({ saved: false });
});

it("saves alerts AT and BEFORE_DUE, and a WHEN_TALKING one with its target, and a Reminder with no date is found as pending (REM-006, REM-012, REM-016)", async () =>
{
  const caller = person();
  const dated = await save(caller, {
    title: "Pagar",
    dueDate: "2999-01-10",
    dueTime: "09:00",
    alerts: [
      { kind: "AT", at: "2999-01-10T08:00", insistUntilConfirmed: null },
      { kind: "BEFORE_DUE", offsetMinutes: 1440 },
    ],
  });
  expect(dated.reminder?.alerts?.map((alert) => alert.kind)).toEqual(["AT", "BEFORE_DUE"]);
  const talking = await save(caller, {
    title: "Falar do orçamento",
    alerts: [{ kind: "WHEN_TALKING", targetProviderId: "provider-1", targetName: "Carlos" }],
  });
  expect(talking.reminder?.alerts).toEqual([
    { kind: "WHEN_TALKING", whenTalkingTo: "Carlos", insistUntilConfirmed: false },
  ]);
  await save(caller, { title: "Sem data" });
  const pending = (await find(caller)).reminders.map((item) => item.title).sort();
  expect(pending).toEqual(["Falar do orçamento", "Pagar", "Sem data"]);
  expect(
    await call(caller, "save_reminder", {
      newListName: "Casa",
      title: "x",
      alerts: [{ kind: "WHEN_TALKING", targetName: "Sem alvo" }],
    }, SavedSchema),
  )
    .toMatchObject({ saved: false });
});

it("takes the contact reference of a WHEN_TALKING alert: provider:<id> waits for that Provider, any other reference for that person (REM-012)", async () =>
{
  const caller = person();
  const providerId = "019b1000-0000-7000-8000-0000000000cc";
  const saveTalking = async (title: string, alert: Record<string, unknown>): Promise<string> =>
  {
    const saved = await save(caller, {
      title,
      alerts: [{ kind: "WHEN_TALKING", targetName: "Carlos", ...alert }],
    });
    const id = saved.reminder?.id;
    if (id === undefined) throw new Error("The Reminder was not saved");
    return id;
  };
  const toProvider = await saveTalking("Provider", { targetReference: `provider:${providerId}` });
  const toPerson = await saveTalking("Pessoa", { targetReference: "ext-person-7" });
  const notAProvider = await saveTalking("Sem uuid", { targetReference: "provider:not-an-id" });
  const targetOf = (reminderId: string): unknown =>
  {
    const alert = harness.store.saved.find((reminder) => reminder.id === reminderId)?.alerts[0];
    return alert === undefined
      ? undefined
      : { person: alert.targetPersonId, provider: alert.targetProviderId };
  };
  expect(targetOf(toProvider)).toEqual({ person: undefined, provider: providerId });
  expect(targetOf(toPerson)).toEqual({ person: "ext-person-7", provider: undefined });
  // A reference that is not a Provider's is a person: it only matches that exact id, so an invented one never fires.
  expect(targetOf(notAProvider)).toEqual({ person: "provider:not-an-id", provider: undefined });
});

it("completes only the occurrence and says the next date, and keeps a completed Reminder as completed, which cannot be edited or completed twice (REM-019, REM-030)", async () =>
{
  const caller = person();
  const recurring = await save(caller, {
    title: "Óleo",
    dueDate: "2999-01-10",
    recurrence: { frequency: "DAILY", interval: 3 },
  });
  const id = recurring.reminder?.id;
  expect(await call(caller, "complete_reminder", { reminderId: id }, CompletedSchema)).toEqual({
    completed: true,
    nextDueDate: "2999-01-13",
  });
  const all = (await find(caller, "ALL")).reminders;
  expect(
    all.filter((item) => item.title === "Óleo").map((item) => [item.dueDate, item.completedAt !== undefined])
      .sort(),
  )
    .toEqual([["2999-01-10", true], ["2999-01-13", false]]);
  expect(await call(caller, "save_reminder", { reminderId: id, title: "Outro" }, SavedSchema)).toMatchObject({
    saved: false,
    refused: "That Reminder is already completed.",
  });
  const completed = (await find(caller, "COMPLETED")).reminders;
  expect(completed.map((item) => item.title)).toEqual(["Óleo"]);
});

it("refuses an id that is not one of the caller's, for change, complete and delete, whatever list or index it might have been (REM-034)", async () =>
{
  const caller = person();
  const unknown = randomUUID();
  expect(await call(caller, "complete_reminder", { reminderId: unknown }, CompletedSchema)).toMatchObject({
    completed: false,
  });
  expect(await call(caller, "delete_reminder", { reminderId: unknown }, DeletedSchema)).toMatchObject({
    deleted: false,
  });
  expect(await call(caller, "save_reminder", { reminderId: unknown, title: "x" }, SavedSchema)).toMatchObject(
    { saved: false },
  );
  const found = await save(caller, { title: "Real" });
  expect(found.reminder?.id).toMatch(/^[0-9a-f-]{36}$/u);
});

it("removes the fields the person asked to clear and keeps the others; a cleared due date takes its time and the alerts counted from it along (REM-033)", async () =>
{
  const caller = person();
  const saved = await save(caller, {
    title: "Consulta",
    notes: "Levar exames",
    section: "Saúde",
    priority: "HIGH",
    dueDate: "2999-02-10",
    dueTime: "10:00",
    alerts: [
      { kind: "BEFORE_DUE", offsetMinutes: 60 },
      { kind: "AT", at: "2999-02-09T08:00" },
    ],
  });
  const cleared = await call(
    caller,
    "save_reminder",
    { reminderId: saved.reminder?.id, clear: ["dueDate", "notes", "section"] },
    SavedSchema,
  );
  expect(cleared.reminder).toMatchObject({ title: "Consulta" });
  expect(cleared.reminder?.notes).toBeUndefined();
  expect(cleared.reminder?.section).toBeUndefined();
  expect(cleared.reminder?.dueDate).toBeUndefined();
  expect(cleared.reminder?.dueTime).toBeUndefined();
  expect(cleared.reminder?.alerts?.map((alert) => alert.kind)).toEqual(["AT"]);
});

it("refuses a field given and cleared at once, and a recurring Reminder that loses its due date unless its recurrence goes too; clearing both ends the series (REM-019, REM-033)", async () =>
{
  const caller = person();
  const saved = await save(caller, {
    title: "Óleo",
    dueDate: "2999-03-01",
    recurrence: { frequency: "MONTHLY", interval: 6 },
    alerts: [{ kind: "BEFORE_DUE", offsetMinutes: 1440 }],
  });
  const reminderId = saved.reminder?.id;
  expect(await call(caller, "save_reminder", { reminderId, notes: "x", clear: ["notes"] }, SavedSchema))
    .toMatchObject({ saved: false });
  expect(await call(caller, "save_reminder", { reminderId, clear: ["dueDate"] }, SavedSchema)).toMatchObject({
    saved: false,
  });
  const ended = await call(
    caller,
    "save_reminder",
    { reminderId, clear: ["recurrence", "alerts"] },
    SavedSchema,
  );
  expect(ended.reminder?.recurrence).toBeUndefined();
  expect(ended.reminder?.alerts).toBeUndefined();
  expect(ended.reminder?.dueDate).toBe("2999-03-01");
});

it("keeps a daily summary as a daily Reminder that alerts at its time, and ends it with its recurrence (REM-021)", async () =>
{
  const caller = person();
  const summary = await save(caller, {
    title: "Resumo do dia",
    dueDate: "2999-04-01",
    recurrence: { frequency: "DAILY", interval: 1 },
    dailySummary: true,
    alerts: [{ kind: "AT", at: "2999-04-01T07:00" }],
  });
  expect(summary.reminder).toMatchObject({ dailySummary: true, recurrence: { frequency: "DAILY" } });
  const ended = await call(
    caller,
    "save_reminder",
    { reminderId: summary.reminder?.id, clear: ["recurrence"] },
    SavedSchema,
  );
  expect(ended.reminder?.dailySummary).toBeUndefined();
});

it("updates the Reminder it is given by id, so the same task said again leaves one (REM-038)", async () =>
{
  const caller = person();
  const first = await save(caller, { title: "Comprar leite" });
  const again = await call(
    caller,
    "save_reminder",
    { reminderId: first.reminder?.id, notes: "integral" },
    SavedSchema,
  );
  expect(again.reminder).toMatchObject({ id: first.reminder?.id, notes: "integral" });
  expect((await find(caller)).reminders).toHaveLength(1);
});

it("gives each found Reminder its list, its owner and its assignee, filtered by list and status (REM-032, REM-035)", async () =>
{
  const caller = person({ "x-jarvix-group": "group-1" });
  const mine = await save(caller, { newListName: "Compras", title: "Leite", assigneeId: "person-2" });
  await save(caller, { newListName: "Casa", title: "Lâmpada" });
  const bought = await save(caller, { newListName: "Compras", title: "Pão" });
  await call(caller, "complete_reminder", { reminderId: bought.reminder?.id }, CompletedSchema);
  const shopping = await call(
    caller,
    "find_reminders",
    { status: "OPEN", listId: mine.reminder?.listId },
    FoundSchema,
  );
  expect(shopping.reminders).toEqual([expect.objectContaining({
    title: "Leite",
    list: "Compras",
    owner: "group",
    assigneeId: "person-2",
  })]);
  expect((await find(caller, "ALL")).reminders).toHaveLength(3);
});

it("creates the group's list for an offer only when the offer is made, and in a person's own conversation offers nothing and creates nothing (REM-039)", async () =>
{
  const group = person({ "x-jarvix-group": "group-1" });
  const own = person();
  const offer = { sourceMessageId: "m-1", title: "Voltar ao lead", status: null, listName: "Pendências" };
  expect((await call(own, "offer_reminder", offer, OfferedSchema)).offered).toBe(false);
  expect((await call(own, "find_reminders", { status: "ALL" }, FoundSchema)).reminders).toEqual([]);
  expect(await call(group, "offer_reminder", offer, OfferedSchema)).toMatchObject({ offered: true });
  const created = await call(
    group,
    "save_reminder",
    { newListName: "pendências", title: "Já existe" },
    SavedSchema,
  );
  expect(created.reminder?.list).toBe("Pendências");
});

it("notes with a yes only the tasks the group was asked about, and leaves one heard after the question for its own", async () =>
{
  const caller = person({ "x-jarvix-group": "group-1" });
  const read = await propose(caller, "Enviar o contrato");
  await call(caller, "ask_proposals", { askedAt: fixedNow.toISOString() }, AskedSchema);
  const later = await propose(caller, "Reservar a sala");
  expect(await call(caller, "accept_proposals", { reminderIds: [read, later] }, AcceptedSchema)).toEqual({
    accepted: [{ id: read }],
    notWaiting: [later],
  });
  expect((await find(caller, "OPEN")).reminders).toMatchObject([{ id: read }]);
  expect((await find(caller, "PROPOSED")).reminders).toMatchObject([{ id: later }]);
});

it("offers exactly these tools on /mcp and on /mcp/application, and these three resources: no calendar sync, no place alerts, no sharing outside the group (REM-046)", async () =>
{
  const { connect } = await import("./support/mcp-harness.ts");
  const client = await connect(harness, person());
  try
  {
    expect((await client.listTools()).tools.map((item) => item.name).sort()).toEqual([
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
    expect((await client.listResources()).resources.map((item) => item.uri).sort()).toEqual([
      "reminders://lists",
      "reminders://open_items",
      "reminders://proposed_items",
    ]);
  }
  finally
  {
    await client.close();
  }
  const application = await connect(harness, person(), "APPLICATION");
  try
  {
    expect((await application.listTools()).tools.map((item) => item.name).sort()).toEqual([
      "ask_proposals",
      "complete_work_reminders",
      "discard_proposals",
      "erase_group",
      "erase_person",
      "erase_tenant",
      "fire_talk_alerts",
      "link_work_reminder",
      "record_routine_run",
      "set_work_reminders_open",
    ]);
    expect((await application.listResources().then((listed) => listed.resources, () => [])).length).toBe(0);
    // A model tool is not served on the application's path.
    await expect(application.callTool({ name: "find_reminders", arguments: { status: "OPEN" } })).rejects
      .toMatchObject({ code: -32602 });
  }
  finally
  {
    await application.close();
  }
});

it("fires the alerts that wait for whom the caller talked with, once each, only the caller's own, and refuses an input naming neither or both (REM-013)", async () =>
{
  const alert = {
    reminderId: randomUUID(),
    alertIndex: 0,
    title: "Falar do orçamento",
    targetName: "Carlos",
    noticeId: randomUUID(),
  };
  harness.store.waitingTalk.push({ recipientId: "person-1", personId: "person-9", alert });
  const caller = person();
  const talked = { talkedPersonId: "person-9", talkedProviderId: null };
  const other = { ...caller, headers: { ...caller.headers, "x-jarvix-person": "person-2" } };
  expect((await call(other, "fire_talk_alerts", talked, FiredSchema)).fired).toEqual([]);
  expect(await call(caller, "fire_talk_alerts", talked, FiredSchema)).toEqual({ fired: [alert] });
  expect((await call(caller, "fire_talk_alerts", talked, FiredSchema)).fired).toEqual([]);
  const nobody: Caller = { access: caller.access, headers: { "x-jarvix-tenant": "t-nobody" } };
  expect((await call(nobody, "fire_talk_alerts", talked, FiredSchema)).refused).toEqual(expect.any(String));
  const client = await (await import("./support/mcp-harness.ts")).connect(harness, caller, "APPLICATION");
  try
  {
    for (const bad of [
      { talkedPersonId: null, talkedProviderId: null },
      { talkedPersonId: "a", talkedProviderId: "b" },
    ])
    {
      expect((await client.callTool({ name: "fire_talk_alerts", arguments: bad })).isError).toBe(true);
    }
  }
  finally
  {
    await client.close();
  }
});

it("returns the undated Reminders with a due range only when asked to include them, as a summary of what is pending does (REM-016, REM-021)", async () =>
{
  const caller = person();
  await save(caller, { title: "atrasado", dueDate: "2998-12-30" });
  await save(caller, { title: "hoje", dueDate: "2999-01-02" });
  await save(caller, { title: "depois", dueDate: "2999-01-20" });
  await save(caller, { title: "sem data" });
  const titles = async (extra: Record<string, unknown>) =>
    (await call(caller, "find_reminders", { status: "OPEN", dueTo: "2999-01-02", ...extra }, FoundSchema))
      .reminders
      .map((item) => item.title).sort();
  expect(await titles({})).toEqual(["atrasado", "hoje"]);
  expect(await titles({ includeUndated: false })).toEqual(["atrasado", "hoje"]);
  expect(await titles({ includeUndated: true })).toEqual(["atrasado", "hoje", "sem data"]);
});

it("assigns a group's Reminder only to a member of that group, and a personal one to nobody, checking only when the assignee or the list changes (REM-024)", async () =>
{
  const tenant = `t-${randomUUID()}`;
  const group = (members: string): Caller => ({
    access: "access-of-app-a",
    headers: {
      "x-jarvix-tenant": tenant,
      "x-jarvix-person": "person-1",
      "x-jarvix-group": "group-1",
      "x-jarvix-group-members": members,
    },
  });
  const personal: Caller = {
    access: "access-of-app-a",
    headers: { "x-jarvix-tenant": tenant, "x-jarvix-person": "person-1" },
  };
  const refusedPersonal = await save(personal, { title: "Pessoal", assigneeId: "person-2" });
  expect(refusedPersonal.saved).toBe(false);
  expect(refusedPersonal.refused).toContain("personal list has no assignee");
  const members = group("person-1,person-2");
  expect(await save(members, { title: "De outro", assigneeId: "person-3" })).toMatchObject({ saved: false });
  const assigned = await save(members, { title: "Da Ana", assigneeId: "person-2" });
  expect(assigned.reminder).toMatchObject({ assigneeId: "person-2" });
  // The assignee leaves the group: the Reminder can still be edited, and kept as assigned to them.
  const left = group("person-1");
  expect(await call(left, "save_reminder", { reminderId: assigned.reminder?.id, notes: "novo" }, SavedSchema))
    .toMatchObject({ saved: true, reminder: { assigneeId: "person-2" } });
  expect(
    await call(
      left,
      "save_reminder",
      { reminderId: assigned.reminder?.id, assigneeId: "person-2" },
      SavedSchema,
    ),
  )
    .toMatchObject({ saved: true });
  expect(
    await call(
      left,
      "save_reminder",
      { reminderId: assigned.reminder?.id, assigneeId: "person-3" },
      SavedSchema,
    ),
  )
    .toMatchObject({ saved: false });
});

it("notifies a new assignee other than the speaker once when assigned outside the group, and nobody in the group's own conversation or when the assignee is the speaker or unchanged (REM-026)", async () =>
{
  const tenant = `t-${randomUUID()}`;
  const group: Caller = {
    access: "access-of-app-a",
    headers: {
      "x-jarvix-tenant": tenant,
      "x-jarvix-person": "person-1",
      "x-jarvix-group": "group-1",
      "x-jarvix-group-members": "person-1,person-2",
    },
  };
  const inGroup = await save(group, { title: "Dito no grupo", assigneeId: "person-2" });
  expect(inGroup.reminder).toMatchObject({ assigneeId: "person-2" });
  expect(inGroup.notified).toBeUndefined();
  expect(harness.store.assigned).not.toContain(inGroup.reminder?.id);
  const alone: Caller = {
    access: "access-of-app-a",
    headers: {
      "x-jarvix-tenant": tenant,
      "x-jarvix-person": "person-1",
      "x-jarvix-person-groups": "group-1",
    },
  };
  const onList = (input: Record<string, unknown>) =>
    call(alone, "save_reminder", { listId: inGroup.reminder?.listId, ...input }, SavedSchema);
  const own = await onList({ title: "Minha", assigneeId: "person-1" });
  expect(own.notified).toBeUndefined();
  const given = await onList({ title: "Da Ana", assigneeId: "person-2" });
  expect(given.notified).toBe(true);
  const edited = await call(
    alone,
    "save_reminder",
    { reminderId: given.reminder?.id, notes: "mais" },
    SavedSchema,
  );
  expect(edited.notified).toBeUndefined();
  expect(harness.store.assigned.filter((id) => id === given.reminder?.id)).toHaveLength(1);
  expect(harness.store.assigned).not.toContain(own.reminder?.id);
});

it("in a group, fires every waiting member except the talker, and without the group only the caller (REM-013)", async () =>
{
  const tenant = `t-${randomUUID()}`;
  const group: Caller = {
    access: "access-of-app-a",
    headers: {
      "x-jarvix-tenant": tenant,
      "x-jarvix-person": "person-1",
      "x-jarvix-group": "group-1",
      "x-jarvix-group-members": "person-1,person-2,person-3",
    },
  };
  const alertOf = (title: string) => ({
    reminderId: randomUUID(),
    alertIndex: 0,
    title,
    targetName: "Ana",
    noticeId: randomUUID(),
  });
  const [own, second, third, outside] = [alertOf("dela"), alertOf("do 2"), alertOf("do 3"), alertOf("fora")];
  harness.store.waitingTalk.push(
    { recipientId: "person-1", personId: "person-1", alert: own },
    { recipientId: "person-2", personId: "person-1", alert: second },
    { recipientId: "person-3", personId: "person-1", alert: third },
    { recipientId: "person-9", personId: "person-1", alert: outside },
  );
  const talked = { talkedPersonId: "person-1", talkedProviderId: null };
  const direct: Caller = {
    access: group.access,
    headers: { "x-jarvix-tenant": tenant, "x-jarvix-person": "person-2" },
  };
  expect((await call(direct, "fire_talk_alerts", talked, FiredSchema)).fired).toEqual([second]);
  harness.store.waitingTalk.push({ recipientId: "person-2", personId: "person-1", alert: second });
  expect((await call(group, "fire_talk_alerts", talked, FiredSchema)).fired).toEqual([third, second]);
});

it("in a group's work, a provider talking fires every waiting member, and without the group only the caller (REM-013)", async () =>
{
  const tenant = `t-${randomUUID()}`;
  const group: Caller = {
    access: "access-of-app-a",
    headers: {
      "x-jarvix-tenant": tenant,
      "x-jarvix-person": "person-1",
      "x-jarvix-group": "group-1",
      "x-jarvix-group-members": "person-1,person-2,person-3",
    },
  };
  const alertOf = (title: string) => ({
    reminderId: randomUUID(),
    alertIndex: 0,
    title,
    targetName: "Mecânico",
    noticeId: randomUUID(),
  });
  const [first, second, outside] = [alertOf("do 1"), alertOf("do 2"), alertOf("fora")];
  harness.store.waitingTalk.push(
    { recipientId: "person-1", personId: null, providerId: "provider-7", alert: first },
    { recipientId: "person-2", personId: null, providerId: "provider-7", alert: second },
    { recipientId: "person-9", personId: null, providerId: "provider-7", alert: outside },
  );
  const talked = { talkedPersonId: null, talkedProviderId: "provider-7" };
  const direct: Caller = {
    access: group.access,
    headers: { "x-jarvix-tenant": tenant, "x-jarvix-person": "person-2" },
  };
  expect((await call(direct, "fire_talk_alerts", talked, FiredSchema)).fired).toEqual([second]);
  harness.store.waitingTalk.push({
    recipientId: "person-2",
    personId: null,
    providerId: "provider-7",
    alert: second,
  });
  expect((await call(group, "fire_talk_alerts", talked, FiredSchema)).fired.map((item) => item.title).sort())
    .toEqual(["do 1", "do 2"]);
});

it("counts today and a past alert in the zone of the person who speaks, not the service's own", async () =>
{
  // At the service's fixed moment it is 09:00 on 24 December in São Paulo and 01:00 on 25 December in Auckland.
  const alert = {
    title: "À noite",
    dueDate: "2026-12-24",
    dueTime: "20:00",
    alerts: [{ kind: "AT", at: "2026-12-24T20:00", insistUntilConfirmed: false }],
  };
  const inSaoPaulo = person({ "x-jarvix-time-zone": "America/Sao_Paulo" });
  expect(await save(inSaoPaulo, alert)).toMatchObject({ saved: true });
  const inAuckland = person({ "x-jarvix-time-zone": "Pacific/Auckland" });
  expect(await save(inAuckland, alert)).toMatchObject({ saved: false, reason: "NOT_IN_THE_FUTURE" });
});

it("changes where a group's Reminder is reminded, in both directions, and refuses to send it to someone other than who asks", async () =>
{
  const tenant = `t-${randomUUID()}`;
  const member = (id: string): Caller => ({
    access: "access-of-app-a",
    headers: {
      "x-jarvix-tenant": tenant,
      "x-jarvix-person": id,
      "x-jarvix-group": "group-1",
      "x-jarvix-group-members": "person-1,person-2",
    },
  });
  const { reminder } = await save(member("person-1"), { title: "Reunião" });
  expect(reminder?.alertsInPrivate).toBeUndefined();
  const change = (id: string, input: Record<string, unknown>) =>
    call(member(id), "save_reminder", { reminderId: reminder?.id, ...input }, SavedSchema);
  // With no assignee it would reach its creator, not the one who asks.
  const refused = await change("person-2", { alertsInPrivate: true });
  expect(refused).toMatchObject({ saved: false });
  expect(refused.refused).toContain("assign it to them");
  expect((await change("person-1", { alertsInPrivate: true })).reminder?.alertsInPrivate).toBe(true);
  // An edit that does not name the place keeps it, whoever makes it.
  expect((await change("person-2", { notes: "sala 2" })).reminder?.alertsInPrivate).toBe(true);
  expect((await change("person-2", { alertsInPrivate: false })).reminder?.alertsInPrivate).toBeUndefined();
  expect((await change("person-2", { alertsInPrivate: true, assigneeId: "person-2" })).reminder)
    .toMatchObject({ alertsInPrivate: true, assigneeId: "person-2" });
  // It means nothing on a person's list.
  expect((await save(person(), { title: "Pessoal", alertsInPrivate: true })).reminder?.alertsInPrivate)
    .toBeUndefined();
});
