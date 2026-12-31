import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { type ReminderEvent, ReminderEventSchema } from "../../../src/application/notices/reminder-events.ts";
import {
  type ReminderNoticeSender,
  sendDueNotices,
} from "../../../src/application/notices/reminder-notice-delivery.ts";
import type { Reminder as ReminderType } from "../../../src/domain/entities/reminder/reminder.ts";
import { Reminder } from "../../../src/domain/entities/reminder/reminder.ts";
import type {
  ReminderNotice,
  ReminderOwner,
  ReminderRecipient,
  ReminderScope,
} from "../../../src/domain/repositories/reminder/i-reminder-repository.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlReminders } from "../../../src/infrastructure/postgresql/reminder/postgresql-reminders.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

const defaultZone = "America/Sao_Paulo";

type ReminderContent = Parameters<ReminderType["edit"]>[1];

interface IdRow
{
  readonly id: string;
}

interface CountRow
{
  readonly count: string;
}

interface KeptAlertRow
{
  readonly reminderId: string;
  readonly recipientId: string;
  readonly idempotencyKey: string;
  readonly notified: boolean;
}

type DuePayload = Extract<ReminderEvent, DueEventName>["payload"];

interface DueEventName
{
  readonly event: "reminder.due";
}

/** What the notices tell of each due Reminder, alone or together with others. */
function duePayloads(notices: readonly ReminderNotice[]): readonly DuePayload[]
{
  return notices.map((notice) => ReminderEventSchema.parse(JSON.parse(notice.body))).flatMap((event) =>
    event.event === "reminder.due"
      ? [event.payload]
      : event.event === "reminder.due_together"
      ? event.payload.reminders
      : []
  );
}

/**
 * What a migration before V21 does to the rows, from the comment that starts it, with the columns as V21 names them: its
 * functions may have changed since.
 */
function rowChangesOf(file: string, from: string): string
{
  const migration = readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8");
  const start = migration.indexOf(from);
  if (start < 0) throw new Error(`${file} has no such part`);
  return migration.slice(start).replaceAll("${flyway:defaultSchema}", "services_reminders")
    .replaceAll("application_id", "platform_id").replaceAll("tenant_id", "agent_id");
}

interface NextDueRow
{
  readonly next: string | null;
}

let environment: DatabaseEnvironment;
let admin: pg.Pool;
let database: Kysely<DB>;
let reminders: PostgreSqlReminders;

const scope: ReminderScope = { platformId: randomUUID(), tenantId: randomUUID(), agentId: randomUUID() };
// Another agent of the same customer.
const otherAgent: ReminderScope = {
  platformId: scope.platformId,
  tenantId: scope.tenantId,
  agentId: randomUUID(),
};
const personId = randomUUID();
const memberId = randomUUID();
const groupId = randomUUID();
const person: ReminderOwner = { id: personId, kind: "PERSON" };
const group: ReminderOwner = { id: groupId, kind: "GROUP" };
const created = "2026-12-19T12:00:00.000Z";

/** The people the platform says an alert reaches, each in their own time zone. */
const recipients: readonly ReminderRecipient[] = [
  { ownerId: personId, recipientId: personId, timeZone: "America/Sao_Paulo" },
  { ownerId: groupId, recipientId: groupId, timeZone: "America/Sao_Paulo" },
  { ownerId: groupId, recipientId: personId, timeZone: "America/Sao_Paulo" },
  { ownerId: groupId, recipientId: memberId, timeZone: "Europe/Lisbon" },
];

function content(overrides: Partial<ReminderContent> = {}): ReminderContent
{
  return {
    title: "Levar o carro na oficina",
    notes: null,
    section: null,
    links: [],
    tags: [],
    priority: null,
    flagged: false,
    parentReminderId: null,
    dueDate: "2999-01-05",
    dueTime: "09:00",
    alerts: [{ kind: "AT", at: "2999-01-05T09:00", insistUntilConfirmed: false }],
    recurrence: null,
    dailySummary: false,
    assigneeId: null,
    alertsInPrivate: false,
    recipient: null,
    caseId: null,
    caseOpen: false,
    ...overrides,
  };
}

async function save(
  owner: ReminderOwner,
  overrides: Partial<ReminderContent> = {},
  where: ReminderScope = scope,
  name = "Lembretes",
  createdAt = created,
  to: readonly ReminderRecipient[] = recipients,
): Promise<ReminderType>
{
  const list = await reminders.listNamed(where, owner, name);
  return reminders.save(
    where,
    [owner],
    Reminder.create(list.id, content(overrides), personId, createdAt),
    to,
  );
}

const wide = { start: "2999-01-01T00:00:00Z", end: "2999-02-01T00:00:00Z" };

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  admin = new pg.Pool({ connectionString: environment.connectionUrl("reminders_owner") });
  database = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("reminders") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  reminders = new PostgreSqlReminders(database);
}, 300000);

afterAll(async () =>
{
  await database.destroy();
  await admin.end();
  await environment.stop();
}, 300000);

it("shows each owner its lists, names a list once whatever its letters, and nothing to another agent", async () =>
{
  await reminders.listNamed(scope, person, "Casa");
  const shopping = await reminders.listNamed(scope, group, "Compras");
  expect((await reminders.listNamed(scope, group, " compras ")).id).toBe(shopping.id);
  expect((await reminders.lists(scope, [person, group])).map((list) => list.name)).toEqual(
    expect.arrayContaining(["Casa", "Compras"]),
  );
  expect((await reminders.lists(scope, [group])).map((list) => list.name)).toEqual(["Compras"]);
  expect(await reminders.lists(scope, [])).toEqual([]);
  expect(await reminders.lists(otherAgent, [person, group])).toEqual([]);
  expect(await reminders.lists({ ...scope, platformId: randomUUID() }, [person, group])).toEqual([]);
});

it("hides a Reminder from another owner and another agent, and refuses their changes", async () =>
{
  const reminder = await save(person, { title: "Só minha" });
  expect((await reminders.read(scope, [person], reminder.id))?.reminder.title).toBe("Só minha");
  expect(await reminders.read(scope, [group], reminder.id)).toBeNull();
  expect(await reminders.read(otherAgent, [person], reminder.id)).toBeNull();
  await expect(
    reminders.save(
      scope,
      [group],
      reminder.edit(reminder.listId, content({ title: "Invadida" })),
      recipients,
    ),
  )
    .rejects.toThrow();
  await expect(reminders.complete(scope, [group], reminder.id, "2026-12-19", recipients)).rejects.toThrow();
  await expect(reminders.delete(otherAgent, [person], reminder.id)).rejects.toThrow();
  expect((await reminders.read(scope, [person], reminder.id))?.reminder.completedAt).toBeNull();
});

it("keeps rows invisible to a transaction that names no agent", async () =>
{
  await save(person, { title: "Escopo" });
  const count = await database.selectFrom("reminder").select(({ fn }) => fn.countAll<string>().as("count"))
    .executeTakeFirstOrThrow();
  expect(Number(count.count)).toBe(0);
  const forced = await admin.query<CountRow>("SELECT count(*) FROM reminder");
  expect(Number(forced.rows[0]?.count)).toBeGreaterThan(0);
});

it("says a timed alert falls at its local moment in each recipient's time zone, with a stable key", async () =>
{
  const reminder = await save(person, {
    alerts: [{ kind: "AT", at: "2999-01-05T09:00", insistUntilConfirmed: true }],
  });
  const [alert] = (await reminders.alertsDue(scope, [person], wide)).filter((item) =>
    item.reminderId === reminder.id
  );
  expect(alert?.dueAt).toBe("2999-01-05T12:00:00.000Z");
  expect(alert?.insistUntilConfirmed).toBe(true);
  expect(alert?.recipientId).toBe(personId);
  expect(alert?.idempotencyKey).toBe(`reminder-alert:${reminder.id}:0:${personId}:2999-01-05T12:00:00Z`);
  const again = await reminders.alertsDue(scope, [person], wide);
  expect(again.filter((item) => item.reminderId === reminder.id)).toEqual([alert]);
});

it("alerts the group once for a Reminder on its list, assigned or not, and only the assignee, in their time zone, when asked for in private", async () =>
{
  const shared = await save(
    group,
    {
      dueDate: "2999-02-10",
      alerts: [{ kind: "AT", at: "2999-02-10T09:00", insistUntilConfirmed: false }],
    },
    scope,
    "Compras",
  );
  const window = { start: "2999-02-01T00:00:00Z", end: "2999-03-01T00:00:00Z" };
  const forGroup = (await reminders.alertsDue(scope, [group], window))
    .filter((item) => item.reminderId === shared.id);
  expect(forGroup.map((item) => [item.recipientId, item.dueAt])).toEqual([
    [groupId, "2999-02-10T12:00:00.000Z"],
  ]);
  const alerting = {
    dueDate: "2999-02-10",
    alerts: [{ kind: "AT" as const, at: "2999-02-10T09:00", insistUntilConfirmed: false }],
    assigneeId: memberId,
  };
  const whom = async (alertsInPrivate: boolean) =>
  {
    await reminders.save(
      scope,
      [group],
      shared.edit(shared.listId, content({ ...alerting, alertsInPrivate })),
      recipients,
    );
    return (await reminders.alertsDue(scope, [group], window))
      .filter((item) => item.reminderId === shared.id).map((item) => [item.recipientId, item.dueAt]);
  };
  expect(await whom(false)).toEqual([[groupId, "2999-02-10T12:00:00.000Z"]]);
  expect(await whom(true)).toEqual([[memberId, "2999-02-10T09:00:00.000Z"]]);
  expect((await reminders.read(scope, [group], shared.id))?.reminder.alertsInPrivate).toBe(true);
  expect(await whom(false)).toEqual([[groupId, "2999-02-10T12:00:00.000Z"]]);
  expect((await reminders.read(scope, [group], shared.id))?.reminder.alertsInPrivate).toBe(false);
});

it("sends the private alerts of an unassigned Reminder of a Group to its creator, who can be insisted with, and keeps it on the next occurrence", async () =>
{
  const own = freshScope();
  const mine = await save(group, {
    dueDate: "2999-09-01",
    dueTime: "09:00",
    alerts: [{ kind: "AT", at: "2999-09-01T09:00", insistUntilConfirmed: true }],
    recurrence: { frequency: "DAILY", interval: 1 },
    alertsInPrivate: true,
  }, own);
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-09-01T14:00:00Z", 10, 0);
  expect(ReminderEventSchema.parse(JSON.parse(notice?.body ?? "")).payload).toMatchObject({
    recipientId: personId,
    insistUntilConfirmed: true,
  });
  expect(await waitingInsistences(own, mine.id)).toHaveLength(1);
  // An edit that leaves the place as it is keeps the repetition; the Group's alert has none.
  const same = content({
    dueDate: "2999-09-01",
    alerts: [{ kind: "AT", at: "2999-09-01T10:00", insistUntilConfirmed: true }],
    recurrence: { frequency: "DAILY", interval: 1 },
    alertsInPrivate: true,
  });
  const edited = await reminders.save(own, [group], mine.edit(mine.listId, same), recipients);
  expect(await waitingInsistences(own, mine.id)).toHaveLength(1);
  const { next } = await reminders.complete(own, [group], mine.id, "2999-09-01", recipients);
  expect(next?.alertsInPrivate).toBe(true);
  const window = { start: "2999-09-02T00:00:00Z", end: "2999-09-03T00:00:00Z" };
  const due = async () =>
    (await reminders.alertsDue(own, [group], window)).filter((item) => item.reminderId === next?.id)
      .map((item) => item.recipientId);
  expect(await due()).toEqual([personId]);
  if (next === null) throw new Error("There is no next occurrence");
  await reminders.save(
    own,
    [group],
    next.edit(
      edited.listId,
      content({
        dueDate: next.dueDate,
        dueTime: next.dueTime,
        alerts: next.alerts,
        recurrence: next.recurrence,
      }),
    ),
    recipients,
  );
  expect(await due()).toEqual([groupId]);
});

it("alerts at 9:00 of the day before a due day with no time, and a window excludes its end", async () =>
{
  const reminder = await save(person, {
    dueDate: "2999-03-10",
    dueTime: null,
    alerts: [{ kind: "BEFORE_DUE", offsetMinutes: 1440, insistUntilConfirmed: false }],
  });
  const from = "2999-03-09T12:00:00.000Z";
  const due = await reminders.alertsDue(scope, [person], { start: from, end: "2999-03-09T12:00:01Z" });
  expect(due.filter((item) => item.reminderId === reminder.id).map((item) => item.dueAt)).toEqual([from]);
  const ended = await reminders.alertsDue(scope, [person], { start: "2999-03-09T11:00:00Z", end: from });
  expect(ended.filter((item) => item.reminderId === reminder.id)).toEqual([]);
});

it("moves an alert before a timed due moment by its offset", async () =>
{
  const reminder = await save(person, {
    dueDate: "2999-04-10",
    dueTime: "15:30",
    alerts: [{ kind: "BEFORE_DUE", offsetMinutes: 90, insistUntilConfirmed: false }],
  });
  const due = await reminders.alertsDue(scope, [person], {
    start: "2999-04-01T00:00:00Z",
    end: "2999-05-01T00:00:00Z",
  });
  expect(due.find((item) => item.reminderId === reminder.id)?.dueAt).toBe("2999-04-10T17:00:00.000Z");
});

it("says no alert for a completed Reminder, and completing it again changes nothing", async () =>
{
  const reminder = await save(person, {
    dueDate: "2999-05-10",
    alerts: [{ kind: "AT", at: "2999-05-10T09:00", insistUntilConfirmed: false }],
  });
  const first = await reminders.complete(scope, [person], reminder.id, "2026-12-19", recipients);
  expect(first.reminder.completedAt).not.toBeNull();
  expect(first.next).toBeNull();
  const second = await reminders.complete(scope, [person], reminder.id, "2026-12-19", recipients);
  expect(second.reminder.completedAt).toBe(first.reminder.completedAt);
  const due = await reminders.alertsDue(scope, [person], {
    start: "2999-05-01T00:00:00Z",
    end: "2999-06-01T00:00:00Z",
  });
  expect(due.filter((item) => item.reminderId === reminder.id)).toEqual([]);
});

it("completes one occurrence of a recurring Reminder and creates the next once, with its alerts moved", async () =>
{
  // An assignee belongs to a group's list: a personal list has none, so its next occurrence has none either.
  const reminder = await save(group, {
    dueDate: "2999-06-01",
    alerts: [{ kind: "AT", at: "2999-06-01T08:00", insistUntilConfirmed: false }],
    recurrence: { frequency: "WEEKLY", interval: 1 },
    assigneeId: personId,
  });
  const done = await reminders.complete(scope, [group], reminder.id, "2026-12-19", recipients);
  expect(done.next?.dueDate).toBe("2999-06-08");
  expect(done.next?.alerts[0]?.at).toBe("2999-06-08T08:00");
  expect(done.next?.assigneeId).toBe(personId);
  await reminders.complete(scope, [group], reminder.id, "2026-12-19", recipients);
  const open = await reminders.find(scope, [group], { status: "OPEN", text: "oficina" }, 100);
  expect(open.filter((entry) => entry.reminder.dueDate === "2999-06-08")).toHaveLength(1);
});

it("follows an occurrence completed late with the first one still to come, and ends the series at its end", async () =>
{
  const reminder = await save(person, {
    dueDate: "2999-07-01",
    alerts: [],
    recurrence: { frequency: "DAILY", interval: 1, until: "2999-07-10" },
  });
  const late = await reminders.complete(scope, [person], reminder.id, "2999-07-05", recipients);
  expect(late.next?.dueDate).toBe("2999-07-05");
  if (late.next === null) throw new Error("The next occurrence is missing");
  const last = await reminders.complete(scope, [person], late.next.id, "2999-07-10", recipients);
  expect(last.next?.dueDate).toBe("2999-07-10");
  if (last.next === null) throw new Error("The next occurrence is missing");
  expect((await reminders.complete(scope, [person], last.next.id, "2999-07-11", recipients)).next).toBeNull();
});

it("refuses a malformed recurrence, a recurrence without a due date and a daily summary that does not repeat", async () =>
{
  await expect(save(person, { recurrence: { frequency: "DAILY", interval: 0 } })).rejects.toThrow();
  await expect(
    save(person, {
      dueDate: null,
      dueTime: null,
      alerts: [],
      recurrence: { frequency: "DAILY", interval: 1 },
    }),
  )
    .rejects.toThrow();
  await expect(save(person, { dailySummary: true })).rejects.toThrow();
  await expect(
    admin.query(
      "SELECT reminder_recurrence_is_valid('{\"frequency\":\"DAILY\",\"interval\":1,\"weekdays\":[1]}')",
    ),
  )
    .resolves.toMatchObject({ rows: [{ reminder_recurrence_is_valid: false }] });
});

it("computes the next occurrence of each recurrence, from its own day and never before the earliest day", async () =>
{
  const nextDue = async (due: string, recurrence: unknown, earliest: string): Promise<string | null> =>
    (await admin.query<NextDueRow>(
      "SELECT reminder_next_due($1::date, $2::jsonb, $3::date)::text AS next",
      [due, JSON.stringify(recurrence), earliest],
    )).rows[0]?.next ?? null;
  const daily = { frequency: "DAILY", interval: 1 };
  expect(await nextDue("2027-01-10", daily, "2027-01-10")).toBe("2027-01-11");
  expect(await nextDue("2027-01-10", { frequency: "DAILY", interval: 3 }, "2027-01-10")).toBe("2027-01-13");
  expect(await nextDue("2027-01-10", { frequency: "WEEKLY", interval: 2 }, "2027-01-10")).toBe("2027-01-24");
  // Mondays, Wednesdays and Fridays: 11 January 2027 is a Monday.
  const weekdays = { frequency: "WEEKLY", interval: 1, weekdays: [5, 1, 3] };
  expect(await nextDue("2027-01-11", weekdays, "2027-01-11")).toBe("2027-01-13");
  expect(await nextDue("2027-01-15", weekdays, "2027-01-15")).toBe("2027-01-18");
  expect(await nextDue("2027-01-15", { ...weekdays, interval: 2 }, "2027-01-15")).toBe("2027-01-25");
  expect(await nextDue("2027-01-10", { frequency: "MONTHLY", interval: 6 }, "2027-01-10")).toBe("2027-07-10");
  expect(await nextDue("2027-01-31", { frequency: "MONTHLY", interval: 1 }, "2027-01-31")).toBe("2027-02-28");
  expect(await nextDue("2028-02-29", { frequency: "YEARLY", interval: 1 }, "2028-02-29")).toBe("2029-02-28");
  // The end is the last day it may repeat on.
  expect(
    await nextDue("2027-01-10", { frequency: "MONTHLY", interval: 1, until: "2027-02-10" }, "2027-01-10"),
  )
    .toBe("2027-02-10");
  expect(
    await nextDue("2027-01-10", { frequency: "MONTHLY", interval: 1, until: "2027-02-09" }, "2027-01-10"),
  )
    .toBeNull();
  // Completed late, the next occurrence is the first one still to come, counted from the late one's day.
  expect(await nextDue("2026-01-10", { frequency: "MONTHLY", interval: 6 }, "2027-03-01")).toBe("2027-07-10");
  expect(await nextDue("2026-12-01", daily, "2026-12-19")).toBe("2026-12-19");
  expect(
    await nextDue("2026-01-10", { frequency: "MONTHLY", interval: 6, until: "2026-12-31" }, "2027-03-01"),
  )
    .toBeNull();
});

it("deletes a Reminder with its subtasks, and refuses a subtask on another list", async () =>
{
  const parent = await save(person, { title: "Mudança" });
  const sub = await reminders.save(
    scope,
    [person],
    Reminder.create(
      parent.listId,
      content({ title: "Caixas", parentReminderId: parent.id }),
      personId,
      created,
    ),
    recipients,
  );
  const other = await reminders.listNamed(scope, person, "Outra");
  await expect(
    reminders.save(
      scope,
      [person],
      Reminder.create(other.id, content({ parentReminderId: parent.id }), personId, created),
      recipients,
    ),
  )
    .rejects.toThrow();
  await reminders.delete(scope, [person], parent.id);
  expect(await reminders.read(scope, [person], parent.id)).toBeNull();
  expect(await reminders.read(scope, [person], sub.id)).toBeNull();
});

it("finds a day's open Reminders, the late ones and the undated ones together", async () =>
{
  const list = await reminders.listNamed(scope, person, "Resumo");
  const make = (title: string, dueDate: string | null) =>
    reminders.save(
      scope,
      [person],
      Reminder.create(list.id, content({ title, dueDate, dueTime: null, alerts: [] }), personId, created),
      recipients,
    );
  await Promise.all([
    make("atrasado", "2998-12-30"),
    make("hoje", "2999-01-02"),
    make("depois", "2999-01-20"),
    make("sem data", null),
  ]);
  const found = await reminders.find(scope, [person], {
    listId: list.id,
    status: "OPEN",
    dueTo: "2999-01-02",
    includeUndated: true,
  }, 10);
  expect(found.map((entry) => entry.reminder.title).sort()).toEqual(["atrasado", "hoje", "sem data"]);
  expect(await reminders.find(scope, [person], { listId: list.id, status: "OPEN" }, 2)).toHaveLength(2);
  expect(() => reminders.find(scope, [person], { status: "ALL" }, 0)).toThrow();
});

it("keeps a WHEN_TALKING alert's definition and lists it for the one talked with, once set and not after completion", async () =>
{
  const target = randomUUID();
  const reminder = await save(person, {
    dueDate: null,
    dueTime: null,
    alerts: [{
      kind: "WHEN_TALKING",
      targetPersonId: target,
      targetName: "Carlos",
      insistUntilConfirmed: false,
    }],
  });
  const waiting = await reminders.talkAlertsWaiting(scope, [person], { personId: target, providerId: null });
  expect(waiting).toEqual([{
    reminderId: reminder.id,
    alertIndex: 0,
    recipientId: personId,
    idempotencyKey: `reminder-talk:${reminder.id}:0:${personId}:${target}`,
  }]);
  expect(await reminders.talkAlertsWaiting(scope, [person], { personId: randomUUID(), providerId: null }))
    .toEqual([]);
  expect(await reminders.talkAlertsWaiting(otherAgent, [person], { personId: target, providerId: null }))
    .toEqual([]);
  await reminders.complete(scope, [person], reminder.id, "2026-12-19", recipients);
  expect(await reminders.talkAlertsWaiting(scope, [person], { personId: target, providerId: null })).toEqual(
    [],
  );
});

it("moves a daily summary to its next day when its notice is delivered or dropped, once, and no other notice moves a Reminder", async () =>
{
  const own = freshScope();
  const summary = await save(person, {
    dueDate: "2999-08-01",
    dueTime: null,
    alerts: [{ kind: "AT", at: "2999-08-01T07:00", insistUntilConfirmed: false }],
    recurrence: { frequency: "DAILY", interval: 1 },
    dailySummary: true,
  }, own);
  const plain = await save(person, {
    dueDate: "2999-08-01",
    dueTime: null,
    alerts: [{ kind: "AT", at: "2999-08-01T07:00", insistUntilConfirmed: false }],
    recurrence: { frequency: "DAILY", interval: 1 },
  }, own);
  expect(await reminders.sweep(own, "2999-08-01T11:00:00Z", 100)).toBe(2);
  const notices = await reminders.noticesDue(own, "2999-08-01T11:00:00Z", 10, 0);
  const noticeOf = (reminderId: string): ReminderNotice =>
  {
    const found = notices.find((notice) => notice.body.includes(reminderId));
    if (found === undefined) throw new Error("The notice is missing");
    return found;
  };
  // A failed attempt with another to come leaves the summary where it is.
  await reminders.noticeAttempted(
    own,
    noticeOf(summary.id).id,
    false,
    "2999-08-01T11:00:01Z",
    "2999-08-01T11:05:00Z",
    defaultZone,
  );
  expect((await reminders.read(own, [person], summary.id))?.reminder.dueDate).toBe("2999-08-01");
  // Delivered, it moves to the next day; the other Reminder is not touched by its own notice.
  await reminders.noticeAttempted(
    own,
    noticeOf(summary.id).id,
    true,
    "2999-08-01T11:05:00Z",
    null,
    defaultZone,
  );
  await reminders.noticeAttempted(
    own,
    noticeOf(plain.id).id,
    true,
    "2999-08-01T11:05:00Z",
    null,
    defaultZone,
  );
  expect((await reminders.read(own, [person], summary.id))?.reminder.dueDate).toBe("2999-08-02");
  expect((await reminders.read(own, [person], plain.id))?.reminder.dueDate).toBe("2999-08-01");
  // Telling it again moves nothing: the notice was delivered already.
  await reminders.noticeAttempted(
    own,
    noticeOf(summary.id).id,
    true,
    "2999-08-01T11:06:00Z",
    null,
    defaultZone,
  );
  expect((await reminders.read(own, [person], summary.id))?.reminder.dueDate).toBe("2999-08-02");
});

it("moves a daily summary whose notice was dropped after its attempts, from today in its recipient's time zone", async () =>
{
  const own = freshScope();
  const summary = await save(person, {
    dueDate: "2999-08-10",
    dueTime: null,
    alerts: [{ kind: "AT", at: "2999-08-10T07:00", insistUntilConfirmed: false }],
    recurrence: { frequency: "DAILY", interval: 1 },
    dailySummary: true,
  }, own);
  expect(await reminders.sweep(own, "2999-08-10T11:00:00Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-08-10T11:00:00Z", 10, 0);
  if (notice === undefined) throw new Error("The notice is missing");
  // It is dropped three days late, so the next day counted from its own is the first one on or after today, never one already passed.
  await reminders.noticeAttempted(own, notice.id, false, "2999-08-13T11:00:00Z", null, defaultZone);
  expect((await reminders.read(own, [person], summary.id))?.reminder.dueDate).toBe("2999-08-13");
});

interface InsistenceRow
{
  readonly dueAt: Date;
  readonly idempotencyKey: string;
  readonly notifiedAt: Date | null;
}

interface InsistenceQueryRow
{
  readonly due_at: Date;
  readonly idempotency_key: string;
  readonly notified_at: Date | null;
}

const NoticeKeySchema = z.looseObject({ payload: z.looseObject({ idempotencyKey: z.string() }) });

const waitingInsistences = async (
  own: ReminderScope,
  reminderId: string,
): Promise<readonly InsistenceRow[]> =>
  (await admin.query<InsistenceQueryRow>(
    `SELECT due_at, idempotency_key, notified_at FROM reminder_alert
     WHERE reminder_id = $1 AND agent_id = $2 AND idempotency_key LIKE 'reminder-insist:%'
     ORDER BY due_at`,
    [reminderId, own.agentId],
  )).rows.map((row) => ({
    dueAt: row.due_at,
    idempotencyKey: row.idempotency_key,
    notifiedAt: row.notified_at,
  }));

it("keeps the next repetition of an insisting alert when it fires, moves it on insist_again, and drops it on completion", async () =>
{
  const own = freshScope();
  const reminder = await save(person, {
    dueDate: null,
    dueTime: null,
    alerts: [{ kind: "AT", at: "2999-09-01T09:00", insistUntilConfirmed: true }],
  }, own);
  expect(await waitingInsistences(own, reminder.id)).toEqual([]);
  // The model never calls insist_again: the alert still leaves a second one, a day later, with a key of its own.
  expect(await reminders.sweep(own, "2999-09-01T12:00:00Z", 100)).toBe(1);
  const [original] = (await reminders.noticesDue(own, "2999-09-01T12:00:00Z", 10, 0)).map((notice) =>
    NoticeKeySchema.parse(JSON.parse(notice.body))
  );
  const [repeat, ...others] = await waitingInsistences(own, reminder.id);
  expect(others).toEqual([]);
  expect(repeat?.dueAt.toISOString()).toBe("2999-09-02T12:00:00.000Z");
  expect(repeat?.idempotencyKey).not.toBe(original?.payload.idempotencyKey);
  // Moving it neither adds a second nor repeats: the same moment again moves nothing.
  expect(await reminders.insistAgain(own, reminder.id, personId, "2999-09-01T21:30", defaultZone)).toBe(true);
  expect(await reminders.insistAgain(own, reminder.id, personId, "2999-09-01T21:30", defaultZone)).toBe(true);
  const moved = await waitingInsistences(own, reminder.id);
  expect(moved.map((row) => row.dueAt.toISOString())).toEqual(["2999-09-02T00:30:00.000Z"]);
  // An edit that does not touch it leaves it waiting; it fires as an insisting alert and leaves its own repetition.
  expect(await reminders.sweep(own, "2999-09-02T01:00:00Z", 100)).toBe(1);
  const afterFiring = await waitingInsistences(own, reminder.id);
  expect(afterFiring.filter((row) => row.notifiedAt === null).map((row) => row.dueAt.toISOString())).toEqual([
    "2999-09-03T00:30:00.000Z",
  ]);
  await reminders.complete(own, [person], reminder.id, "2999-09-02", recipients);
  expect((await waitingInsistences(own, reminder.id)).filter((row) => row.notifiedAt === null)).toEqual([]);
  expect(await reminders.insistAgain(own, reminder.id, personId, "2999-09-05T09:00", defaultZone)).toBe(
    false,
  );
});

it("keeps one waiting repetition for a Reminder with two insisting alerts, and none for one written to someone outside", async () =>
{
  const own = freshScope();
  const twice = await save(person, {
    dueDate: null,
    dueTime: null,
    alerts: [
      { kind: "AT", at: "2999-09-01T09:00", insistUntilConfirmed: true },
      { kind: "AT", at: "2999-09-01T10:00", insistUntilConfirmed: true },
    ],
  }, own);
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(2);
  expect(await waitingInsistences(own, twice.id)).toHaveLength(1);
  expect(await reminders.insistAgain(own, twice.id, personId, "2999-09-02T08:00", defaultZone)).toBe(true);
  expect(await waitingInsistences(own, twice.id)).toHaveLength(1);
  // Fired in different sweeps: the repetition that fires leaves its own next one, and still only one waits.
  expect(await reminders.sweep(own, "2999-09-02T12:00:00Z", 100)).toBe(1);
  expect((await waitingInsistences(own, twice.id)).filter((row) => row.notifiedAt === null)).toHaveLength(1);
  const apart = freshScope();
  const spread = await save(person, {
    dueDate: null,
    dueTime: null,
    alerts: [
      { kind: "AT", at: "2999-09-10T09:00", insistUntilConfirmed: true },
      { kind: "AT", at: "2999-09-10T10:00", insistUntilConfirmed: true },
    ],
  }, apart);
  expect(await reminders.sweep(apart, "2999-09-10T12:30:00Z", 1)).toBe(1);
  expect(await reminders.sweep(apart, "2999-09-10T14:00:00Z", 100)).toBe(1);
  expect((await waitingInsistences(apart, spread.id)).filter((row) => row.notifiedAt === null)).toHaveLength(
    1,
  );
  const outside = freshScope();
  const delegated = await save(person, {
    dueDate: null,
    dueTime: null,
    recipient: { phone: "+351000000000" },
    alerts: [{ kind: "AT", at: "2999-09-03T09:00", insistUntilConfirmed: true }],
  }, outside);
  expect(await reminders.sweep(outside, "2999-09-03T14:00:00Z", 100)).toBe(1);
  expect(await waitingInsistences(outside, delegated.id)).toEqual([]);
});

it("never insists in a Group: the first alert is the Group's, the repetitions go to the assignee in private, and stop when the Reminder is no longer theirs", async () =>
{
  const own = freshScope();
  const insisting = {
    dueDate: null,
    dueTime: null,
    alerts: [{ kind: "AT" as const, at: "2999-09-01T09:00", insistUntilConfirmed: true }],
  };
  const shared = await save(group, insisting, own);
  const assigned = await save(group, { ...insisting, assigneeId: memberId }, own);
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(2);
  const payloads = duePayloads(await reminders.noticesDue(own, "2999-09-01T14:00:00Z", 10, 0));
  expect(payloads.find((payload) => payload.reminderId === shared.id)).toMatchObject({
    recipientId: null,
    groupId,
    insistUntilConfirmed: false,
    idempotencyKey: `reminder-alert:${shared.id}:0:${groupId}:2999-09-01T12:00:00Z`,
  });
  expect(payloads.find((payload) => payload.reminderId === assigned.id)).toMatchObject({
    recipientId: null,
    groupId,
    assigneeId: memberId,
    insistUntilConfirmed: false,
  });
  expect(await waitingInsistences(own, shared.id)).toEqual([]);
  expect(await reminders.insistAgain(own, shared.id, personId, "2999-09-02T08:00", defaultZone)).toBe(false);
  expect(await waitingInsistences(own, assigned.id)).toHaveLength(1);
  expect(await reminders.sweep(own, "2999-09-02T14:00:00Z", 100)).toBe(1);
  const repeated = duePayloads(await reminders.noticesDue(own, "2999-09-02T14:00:00Z", 10, 0))
    .filter((payload) => payload.idempotencyKey.startsWith("reminder-insist:"));
  expect(repeated).toMatchObject([{ recipientId: memberId, groupId, insistUntilConfirmed: true }]);
  expect(await reminders.insistAgain(own, assigned.id, memberId, "2999-09-04T08:00", defaultZone)).toBe(true);
  await reminders.save(own, [group], assigned.edit(assigned.listId, content(insisting)), recipients);
  expect((await waitingInsistences(own, assigned.id)).filter((row) => row.notifiedAt === null)).toEqual([]);
});

it("tells a daily summary kept on a Group's list to its creator alone, never to the Group", async () =>
{
  const own = freshScope();
  const summary = await save(group, {
    title: "Resumo",
    dueDate: "2999-10-05",
    dueTime: null,
    alerts: [{ kind: "AT", at: "2999-10-05T07:00", insistUntilConfirmed: false }],
    recurrence: { frequency: "DAILY", interval: 1 },
    dailySummary: true,
  }, own);
  const window = { start: "2999-10-05T00:00:00Z", end: "2999-10-06T00:00:00Z" };
  const due = (await reminders.alertsDue(own, [group], window)).filter((item) =>
    item.reminderId === summary.id
  );
  expect(due.map((item) => item.recipientId)).toEqual([personId]);
});

it("names the creator in the notice of a Group's alert with no assignee, and in no other", async () =>
{
  const own = freshScope();
  const alerts = [{ kind: "AT" as const, at: "2999-09-01T09:00", insistUntilConfirmed: false }];
  const orphan = await save(group, { title: "Sem responsável", alerts }, own);
  const assigned = await save(group, { title: "Com responsável", alerts, assigneeId: memberId }, own);
  const alone = await save(person, { title: "Pessoal", alerts }, own);
  expect(await reminders.sweep(own, "2999-09-01T12:00:01Z", 100)).toBeGreaterThanOrEqual(3);
  const notices = await reminders.noticesDue(own, "2999-09-01T12:00:01Z", 10, 0);
  const payloads = duePayloads(notices);
  const created = (reminderId: string) =>
  {
    const payload = payloads.find((candidate) => candidate.reminderId === reminderId);
    if (payload === undefined) throw new Error("The notice is missing");
    return payload.createdById ?? null;
  };
  // The creator of a Reminder is the person who saved it, whom the Group's alert then tells in private.
  expect(created(orphan.id)).toBe(personId);
  expect(created(assigned.id)).toBeNull();
  expect(created(alone.id)).toBeNull();
});

it("turns the unsent alerts kept for each member into the Group's one, at the creator's moment, and leaves the others", async () =>
{
  const own = freshScope();
  const shared = await save(group, { title: "Do grupo" }, own);
  const orphan = await save(group, { title: "De quem saiu" }, own);
  const assigned = await save(group, { title: "Com responsável", assigneeId: memberId }, own);
  const alone = await save(person, { title: "Pessoal" }, own);
  const rows = async () =>
    (await admin.query<KeptAlertRow>(
      `SELECT reminder_id AS "reminderId", recipient_id AS "recipientId", idempotency_key AS "idempotencyKey",
        notified_at IS NOT NULL AS notified FROM reminder_alert WHERE agent_id = $1 ORDER BY reminder_id, due_at`,
      [own.agentId],
    )).rows;
  const after = await rows();
  // As the service kept them before: one row for each member, a sent one and a repetition waiting.
  await admin.query("DELETE FROM reminder_alert WHERE reminder_id = ANY($1::uuid[])", [[
    shared.id,
    orphan.id,
  ]]);
  const keep = (reminderId: string, whom: string, at: string, key: string, notified: string | null) =>
    admin.query(
      `INSERT INTO reminder_alert (platform_id, tenant_id, agent_id, reminder_id, recipient_id, due_at, idempotency_key,
        notified_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [own.platformId, own.tenantId, own.agentId, reminderId, whom, at, `${key}:${whom}:${at}`, notified],
    );
  const alertOf = (reminderId: string) => `reminder-alert:${reminderId}:0`;
  await keep(shared.id, memberId, "2999-01-05T09:00:00Z", alertOf(shared.id), null);
  await keep(shared.id, personId, "2999-01-05T12:00:00Z", alertOf(shared.id), null);
  await keep(shared.id, memberId, "2999-01-04T09:00:00Z", `reminder-insist:${shared.id}`, null);
  await keep(shared.id, memberId, "2020-01-01T09:00:00Z", alertOf(shared.id), "2020-01-01T09:00:00Z");
  await keep(orphan.id, memberId, "2999-01-05T12:00:00Z", alertOf(orphan.id), null);
  await admin.query(
    rowChangesOf("V14__reminder_group_alert.sql", "-- The unsent alerts kept for each member"),
  );
  const kept = await rows();
  expect(kept.filter((row) => !row.notified)).toEqual(after);
  expect(kept.filter((row) => row.notified).map((row) => row.recipientId)).toEqual([memberId]);
  expect(after.map((row) => [row.reminderId, row.recipientId]).sort()).toEqual([
    [shared.id, groupId],
    [orphan.id, groupId],
    [assigned.id, groupId],
    [alone.id, personId],
  ].sort());
});

it("turns the unsent alert of an assigned Reminder of a Group into the Group's, and leaves its repetition and the private ones", async () =>
{
  const own = freshScope();
  const assigned = await save(group, { title: "Com responsável", assigneeId: memberId }, own);
  const inPrivate = await save(
    group,
    { title: "No privado", assigneeId: memberId, alertsInPrivate: true },
    own,
  );
  const rows = async () =>
    (await admin.query<KeptAlertRow>(
      `SELECT reminder_id AS "reminderId", recipient_id AS "recipientId", idempotency_key AS "idempotencyKey",
        notified_at IS NOT NULL AS notified FROM reminder_alert WHERE agent_id = $1 ORDER BY reminder_id, due_at`,
      [own.agentId],
    )).rows;
  const after = await rows();
  await admin.query(
    `UPDATE reminder_alert SET recipient_id = $2, idempotency_key = replace(idempotency_key, $3, $2)
     WHERE reminder_id = $1`,
    [assigned.id, memberId, groupId],
  );
  const repetition = `reminder-insist:${assigned.id}:${memberId}:2999-01-06T12:00:00Z`;
  await admin.query(
    `INSERT INTO reminder_alert (platform_id, tenant_id, agent_id, reminder_id, recipient_id, due_at, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, '2999-01-06T12:00:00Z', $6)`,
    [own.platformId, own.tenantId, own.agentId, assigned.id, memberId, repetition],
  );
  await admin.query(
    rowChangesOf("V15__reminder_alerts_in_private.sql", "-- The unsent alerts of the assigned Reminders"),
  );
  const kept = await rows();
  expect(kept.filter((row) => row.idempotencyKey !== repetition)).toEqual(after);
  expect(kept.find((row) => row.idempotencyKey === repetition)?.recipientId).toBe(memberId);
  expect(after.find((row) => row.reminderId === assigned.id)?.recipientId).toBe(groupId);
  expect(after.find((row) => row.reminderId === inPrivate.id)?.recipientId).toBe(memberId);
});

it("tells a due alert which list holds its Reminder and its due moment, and the Group when the list is a Group's", async () =>
{
  const own = freshScope();
  await save(
    group,
    {
      title: "Leite",
      dueDate: "2999-10-06",
      dueTime: "09:00",
      alerts: [{ kind: "AT", at: "2999-10-06T07:00", insistUntilConfirmed: false }],
    },
    own,
    "Compras",
  );
  await save(
    person,
    {
      title: "Dentista",
      dueDate: null,
      dueTime: null,
      alerts: [{ kind: "AT", at: "2999-10-06T07:00", insistUntilConfirmed: false }],
    },
    own,
    "Saude",
  );
  await reminders.sweep(own, "2999-10-06T12:00:00Z", 100);
  const payloads = duePayloads(await reminders.noticesDue(own, "2999-10-06T12:00:00Z", 10, 0));
  expect(payloads.find((payload) => payload.title === "Leite")).toMatchObject({
    listName: "Compras",
    dueDate: "2999-10-06",
    dueTime: "09:00",
    recipientId: null,
    groupId,
  });
  expect(payloads.find((payload) => payload.title === "Dentista")).toMatchObject({
    listName: "Saude",
    dueDate: null,
    dueTime: null,
    recipientId: personId,
    groupId: null,
  });
});

it("tells a daily summary the person's open Reminders due by that day or undated, with those of their Groups assigned to them, cut and ordered", async () =>
{
  const own = freshScope();
  const otherGroup: ReminderOwner = { id: randomUUID(), kind: "GROUP" };
  await reminders.noteCaller(own, { personId, groupId, groupMemberIds: [personId] }, defaultZone);
  const open = { alerts: [] };
  await save(person, { ...open, title: "Hoje", dueDate: "2999-10-05", dueTime: "09:00" }, own, "Casa");
  // The undated ones tie on everything but when they were made: the older comes first.
  await save(
    person,
    { ...open, title: "Sem data", dueDate: null, dueTime: null },
    own,
    "Casa",
    "2026-12-19T12:00:01.000Z",
  );
  await save(
    person,
    { ...open, title: "x".repeat(300), dueDate: null, dueTime: null },
    own,
    "Casa",
    "2026-12-19T12:00:02.000Z",
  );
  await save(person, { ...open, title: "Depois", dueDate: "2999-10-09", dueTime: null }, own, "Casa");
  await save(
    group,
    {
      ...open,
      title: "Do grupo",
      dueDate: "2999-10-04",
      dueTime: null,
      caseOpen: true,
      assigneeId: personId,
    },
    own,
    "Compras",
  );
  await save(group, { ...open, title: "De ninguém", dueDate: "2999-10-04", dueTime: null }, own, "Compras");
  await save(
    group,
    { ...open, title: "De outra pessoa", dueDate: "2999-10-04", dueTime: null, assigneeId: memberId },
    own,
    "Compras",
  );
  await save(
    otherGroup,
    { ...open, title: "De outro grupo", dueDate: "2999-10-05", dueTime: null, assigneeId: personId },
    own,
    "Outra",
  );
  await save(
    person,
    {
      title: "Resumo",
      dueDate: "2999-10-05",
      dueTime: null,
      alerts: [{ kind: "AT", at: "2999-10-05T07:00", insistUntilConfirmed: false }],
      recurrence: { frequency: "DAILY", interval: 1 },
      dailySummary: true,
    },
    own,
    "Resumo",
  );
  expect(await reminders.sweep(own, "2999-10-05T11:00:00Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-10-05T11:00:00Z", 10, 0);
  const event = ReminderEventSchema.parse(JSON.parse(notice?.body ?? ""));
  if (event.event !== "reminder.daily_summary_due") throw new Error("The notice is not a daily summary");
  expect(
    event.payload.reminders?.map((
      item,
    ) => [item.title.length > 20 ? item.title.length : item.title, item.groupId]),
  ).toEqual([
    ["Do grupo", groupId],
    ["Hoje", null],
    ["Sem data", null],
    [200, null],
  ]);
  expect(event.payload.reminders?.[0]).toMatchObject({
    listName: "Compras",
    dueDate: "2999-10-04",
    caseOpen: true,
  });
  expect(event.payload.more).toBe(0);
});

it("tells a daily summary with nothing due as an empty list", async () =>
{
  const own = freshScope();
  await save(
    person,
    {
      title: "Resumo",
      dueDate: "2999-10-05",
      dueTime: null,
      alerts: [{ kind: "AT", at: "2999-10-05T07:00", insistUntilConfirmed: false }],
      recurrence: { frequency: "DAILY", interval: 1 },
      dailySummary: true,
    },
    own,
    "Resumo",
  );
  expect(await reminders.sweep(own, "2999-10-05T11:00:00Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-10-05T11:00:00Z", 10, 0);
  const event = ReminderEventSchema.parse(JSON.parse(notice?.body ?? ""));
  expect(event.event === "reminder.daily_summary_due" && event.payload.reminders).toEqual([]);
  expect(event.event === "reminder.daily_summary_due" && event.payload.more).toBe(0);
});

it("erases a person: their lists, their assignments and the talk alerts they set or wait for, and no one else's", async () =>
{
  const erased = randomUUID();
  const kept = randomUUID();
  const own: ReminderOwner = { id: erased, kind: "PERSON" };
  const shared = await save(
    group,
    { title: "Do grupo", assigneeId: erased, alerts: [], dueDate: null, dueTime: null },
    scope,
    "Grupo apagar",
  );
  const mine = await save(
    own,
    { title: "Da pessoa apagada", alerts: [], dueDate: null, dueTime: null },
    scope,
    "Dela",
  );
  await reminders.listNamed(scope, { id: kept, kind: "PERSON" }, "Dele");
  const talkAbout = await save(
    { id: kept, kind: "PERSON" },
    {
      dueDate: null,
      dueTime: null,
      alerts: [{
        kind: "WHEN_TALKING",
        targetPersonId: erased,
        targetName: "Apagada",
        insistUntilConfirmed: false,
      }],
    },
    scope,
    "Dele",
  );
  expect(
    await reminders.talkAlertsWaiting(scope, [{ id: kept, kind: "PERSON" }], {
      personId: erased,
      providerId: null,
    }),
  ).toHaveLength(1);
  expect(await reminders.erasePerson(otherAgent, erased)).toBe(0);
  expect((await reminders.read(scope, [own], mine.id))?.reminder.id).toBe(mine.id);
  expect(await reminders.erasePerson(scope, erased)).toBe(1);
  expect(await reminders.read(scope, [own], mine.id)).toBeNull();
  expect((await reminders.read(scope, [group], shared.id))?.reminder.assigneeId).toBeNull();
  expect(
    await reminders.talkAlertsWaiting(scope, [{ id: kept, kind: "PERSON" }], {
      personId: erased,
      providerId: null,
    }),
  ).toEqual([]);
  const survivor = (await reminders.read(scope, [{ id: kept, kind: "PERSON" }], talkAbout.id))?.reminder;
  expect(survivor?.alerts).toEqual([]);
  expect(await reminders.erasePerson(scope, erased)).toBe(0);
});

it("erases a deleted group's lists with their Reminders, alerts, unsent notices and members, and nothing else, once", async () =>
{
  const own = freshScope();
  const doomed: ReminderOwner = { id: randomUUID(), kind: "GROUP" };
  const surviving: ReminderOwner = { id: randomUUID(), kind: "GROUP" };
  const alerts = [{ kind: "AT" as const, at: "2999-12-01T09:00", insistUntilConfirmed: false }];
  await reminders.noteCaller(
    own,
    { personId, groupId: doomed.id, groupMemberIds: [personId, memberId] },
    defaultZone,
  );
  await reminders.noteCaller(
    own,
    { personId, groupId: surviving.id, groupMemberIds: [personId, memberId] },
    defaultZone,
  );
  const lost = await save(doomed, {
    title: "Do grupo apagado",
    dueDate: null,
    dueTime: null,
    alerts,
    assigneeId: memberId,
  }, own);
  const kept = await save(surviving, {
    title: "De outro grupo",
    dueDate: null,
    dueTime: null,
    alerts,
    assigneeId: memberId,
  }, own);
  const mine = await save(person, { title: "Meu", dueDate: null, dueTime: null, alerts }, own);
  // An assignment leaves one unsent notice for each group Reminder.
  expect(await reminders.notifyAssignee(own, lost.id)).toBe(true);
  expect(await reminders.notifyAssignee(own, kept.id)).toBe(true);
  expect(await reminders.eraseGroup(otherAgent, doomed.id)).toBe(0);
  expect(await reminders.read(own, [doomed], lost.id)).not.toBeNull();
  expect(await reminders.eraseGroup(own, doomed.id)).toBe(1);
  expect(await reminders.read(own, [doomed], lost.id)).toBeNull();
  expect((await reminders.read(own, [surviving], kept.id))?.reminder.id).toBe(kept.id);
  expect((await reminders.read(own, [person], mine.id))?.reminder.id).toBe(mine.id);
  // The doomed group's notice not yet delivered went; the other group's stays to be sent.
  const unsent = (await reminders.noticesDue(own, "2999-01-01T00:00:00Z", 100, 0)).map((notice) =>
    notice.body
  );
  expect(unsent.some((body) => body.includes(lost.id))).toBe(false);
  expect(unsent.some((body) => body.includes(kept.id))).toBe(true);
  expect(await reminders.eraseGroup(own, doomed.id)).toBe(0);
});

/** A scope of its own, so a sweep of the test does not take the alerts of the others. */
function freshScope(): ReminderScope
{
  return { platformId: randomUUID(), tenantId: randomUUID(), agentId: randomUUID() };
}

it("never schedules an alert whose moment has passed, and writes none for an edit off the due date and alerts", async () =>
{
  const own = freshScope();
  const reminder = await save(person, {
    dueDate: "2000-01-05",
    alerts: [{ kind: "AT", at: "2000-01-05T09:00", insistUntilConfirmed: false }],
  }, own);
  expect(
    await reminders.alertsDue(own, [person], { start: "2000-01-01T00:00:00Z", end: "2000-02-01T00:00:00Z" }),
  )
    .toEqual([]);
  const future = await save(person, {}, own);
  await reminders.save(
    own,
    [person],
    future.edit(future.listId, content({ title: "Outro título" })),
    recipients,
  );
  expect(await reminders.alertsDue(own, [person], wide)).toHaveLength(1);
  expect(reminder.id).not.toBe(future.id);
});

it("moves an alert with its edit, and brings it back once when the edit is undone, never twice once notified", async () =>
{
  const own = freshScope();
  const reminder = await save(person, {
    alerts: [{ kind: "AT", at: "2999-01-05T09:00", insistUntilConfirmed: false }],
  }, own);
  const moved = content({ alerts: [{ kind: "AT", at: "2999-01-06T09:00", insistUntilConfirmed: false }] });
  await reminders.save(own, [person], reminder.edit(reminder.listId, moved), recipients);
  expect((await reminders.alertsDue(own, [person], wide)).map((alert) => alert.dueAt)).toEqual([
    "2999-01-06T12:00:00.000Z",
  ]);
  await reminders.save(own, [person], reminder.edit(reminder.listId, content()), recipients);
  expect((await reminders.alertsDue(own, [person], wide)).map((alert) => alert.dueAt)).toEqual([
    "2999-01-05T12:00:00.000Z",
  ]);
  expect(await reminders.sweep(own, "2999-01-05T12:00:01Z", 100)).toBe(1);
  await reminders.save(own, [person], reminder.edit(reminder.listId, moved), recipients);
  await reminders.save(own, [person], reminder.edit(reminder.listId, content()), recipients);
  expect(await reminders.sweep(own, "2999-01-05T12:00:02Z", 100)).toBe(0);
});

it("works out a person's unsent alerts again when their time zone changes", async () =>
{
  const own = freshScope();
  await save(person, {
    alerts: [{ kind: "AT", at: "2999-01-05T09:00", insistUntilConfirmed: false }],
  }, own);
  const lisbon: readonly ReminderRecipient[] = [{
    ownerId: personId,
    recipientId: personId,
    timeZone: "Europe/Lisbon",
  }];
  expect(await reminders.rescheduleRecipient(own, personId, lisbon)).toBe(1);
  expect((await reminders.alertsDue(own, [person], wide)).map((alert) => alert.dueAt)).toEqual([
    "2999-01-05T09:00:00.000Z",
  ]);
});

it("sweeps what is due with no recipients passed, notifying each alert once and keeping its notice", async () =>
{
  const own = freshScope();
  const reminder = await save(person, {
    notes: "contrato assinado, enviar o PDF",
    alerts: [{ kind: "AT", at: "2999-09-01T09:00", insistUntilConfirmed: true }],
  }, own);
  expect((await reminders.scopesDue("2999-09-01T12:00:01Z")).filter((item) => item.agentId === own.agentId))
    .toEqual([own]);
  expect(await reminders.sweep(own, "2999-09-01T11:59:59Z", 100)).toBe(0);
  expect(await reminders.sweep(own, "2999-09-01T12:00:01Z", 100)).toBe(1);
  expect(await reminders.sweep(own, "2999-09-01T12:00:01Z", 100)).toBe(0);
  // Its notice is still to be sent, so the scope is still due until the notice is delivered.
  expect((await reminders.scopesDue("2999-09-01T12:00:01Z")).filter((item) => item.agentId === own.agentId))
    .toEqual([own]);
  const [notice] = await reminders.noticesDue(own, "2999-09-01T12:00:01Z", 10, 0);
  if (notice === undefined) throw new Error("The notice is missing");
  const event = ReminderEventSchema.parse(JSON.parse(notice.body));
  expect(event.id).toBe(notice.id);
  expect(event.event).toBe("reminder.due");
  expect(event.externalAgentId).toBe(own.agentId);
  expect(event.externalTenantId).toBe(own.tenantId);
  expect(event.payload).toMatchObject({
    reminderId: reminder.id,
    recipientId: personId,
    insistUntilConfirmed: true,
    notes: "contrato assinado, enviar o PDF",
  });
  expect(await reminders.noticesDue(otherAgent, "2999-09-01T12:00:01Z", 10, 0)).toEqual([]);
  await reminders.noticeAttempted(own, notice.id, true, "2999-09-01T12:00:02Z", null, defaultZone);
  expect((await reminders.scopesDue("2999-09-01T12:00:03Z")).filter((item) => item.agentId === own.agentId))
    .toEqual([]);
});

it("tells a due alert with null notes when the Reminder has none", async () =>
{
  const own = freshScope();
  await save(person, { alerts: [{ kind: "AT", at: "2999-09-05T09:00", insistUntilConfirmed: false }] }, own);
  expect(await reminders.sweep(own, "2999-09-05T12:00:01Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-09-05T12:00:01Z", 10, 0);
  const event = ReminderEventSchema.parse(JSON.parse(notice?.body ?? ""));
  expect(event.event === "reminder.due" && event.payload.notes).toBeNull();
});

it("tells a daily summary's alert as its own event", async () =>
{
  const own = freshScope();
  await save(person, {
    dueDate: "2999-10-01",
    dueTime: null,
    alerts: [{ kind: "AT", at: "2999-10-01T07:00", insistUntilConfirmed: false }],
    recurrence: { frequency: "DAILY", interval: 1 },
    dailySummary: true,
  }, own);
  expect(await reminders.sweep(own, "2999-10-01T11:00:00Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-10-01T11:00:00Z", 10, 0);
  expect(ReminderEventSchema.parse(JSON.parse(notice?.body ?? "")).event).toBe("reminder.daily_summary_due");
});

it("retries a failed notice after a restart and never sends a delivered one again", async () =>
{
  const own = freshScope();
  await save(person, { alerts: [{ kind: "AT", at: "2999-11-01T09:00", insistUntilConfirmed: false }] }, own);
  await reminders.sweep(own, "2999-11-01T12:00:00Z", 100);
  const sent: string[] = [];
  const failing: ReminderNoticeSender = (notice, now) =>
  {
    sent.push(notice.body);
    return Promise.resolve({
      delivery: { failure: "NETWORK_ERROR", status: null },
      retryAt: new Date(now.getTime() + 60000),
    });
  };
  const delivering: ReminderNoticeSender = (notice) =>
  {
    sent.push(notice.body);
    return Promise.resolve({ delivery: { failure: null, status: 200 }, retryAt: null });
  };
  const start = new Date("2999-11-01T12:00:00Z");
  expect(await sendDueNotices(reminders, own, failing, start, 10, defaultZone)).toBe(1);
  // A new process: its own pool and store, with nothing remembered.
  const restartedDatabase = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("reminders") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  try
  {
    const restarted = new PostgreSqlReminders(restartedDatabase);
    expect(
      await sendDueNotices(restarted, own, delivering, new Date(start.getTime() + 30000), 10, defaultZone),
    ).toBe(0);
    expect(
      await sendDueNotices(restarted, own, delivering, new Date(start.getTime() + 61000), 10, defaultZone),
    ).toBe(1);
    expect(
      await sendDueNotices(restarted, own, delivering, new Date(start.getTime() + 3600000), 10, defaultZone),
    ).toBe(0);
  }
  finally
  {
    await restartedDatabase.destroy();
  }
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);
});

it("keeps a notice with no next attempt once the attempts are over", async () =>
{
  const own = freshScope();
  await save(person, { alerts: [{ kind: "AT", at: "2999-12-01T09:00", insistUntilConfirmed: false }] }, own);
  await reminders.sweep(own, "2999-12-01T12:00:00Z", 100);
  const [notice] = await reminders.noticesDue(own, "2999-12-01T12:00:00Z", 10, 0);
  if (notice === undefined) throw new Error("The notice is missing");
  await reminders.noticeAttempted(own, notice.id, false, "2999-12-01T12:00:00Z", null, defaultZone);
  expect(await reminders.noticesDue(own, "3000-01-01T00:00:00Z", 10, 0)).toEqual([]);
});

it("refuses a subtask or a talk alert that points into another agent", async () =>
{
  const parent = await save(person, { title: "De outro inquilino" });
  const list = await admin.query<IdRow>("SELECT id FROM reminder_list WHERE id = $1", [parent.listId]);
  expect(list.rows).toHaveLength(1);
  const foreign = freshScope();
  const foreignList = await admin.query<IdRow>(
    "INSERT INTO reminder_list (platform_id, tenant_id, agent_id, owner_id, owner_kind, name) VALUES ($1, $2, $3, $4, 'PERSON', 'X') RETURNING id",
    [foreign.platformId, foreign.tenantId, foreign.agentId, personId],
  );
  await expect(admin.query(
    "INSERT INTO reminder (platform_id, tenant_id, agent_id, list_id, title, parent_reminder_id) VALUES ($1, $2, $3, $4, 'filha', $5)",
    [foreign.platformId, foreign.tenantId, foreign.agentId, foreignList.rows[0]?.id, parent.id],
  )).rejects.toThrow();
  await expect(admin.query(
    "INSERT INTO reminder_talk_alert (platform_id, tenant_id, agent_id, reminder_id, alert_index, recipient_id, target_person_id) VALUES ($1, $2, $3, $4, 0, $5, $5)",
    [foreign.platformId, foreign.tenantId, foreign.agentId, parent.id, personId],
  )).rejects.toThrow();
});

it("keeps the recipient and the case the caller set, and tells them with the assignee and the insist flag in its notice", async () =>
{
  const own = freshScope();
  const caseId = randomUUID();
  const recipient = { address: "5520999990000@s.whatsapp.net", note: ["opaque", 1] };
  const saved = await save(person, {
    assigneeId: personId,
    recipient,
    caseId,
    alerts: [{ kind: "AT", at: "2999-02-01T09:00", insistUntilConfirmed: true }],
  }, own);
  expect(saved.recipient).toEqual(recipient);
  expect(saved.caseId).toBe(caseId);
  const read = (await reminders.read(own, [person], saved.id))?.reminder;
  expect(read?.recipient).toEqual(recipient);
  expect(read?.caseId).toBe(caseId);
  await save(person, { title: "Of another case", alerts: [], caseId: randomUUID() }, own);
  expect(
    (await reminders.find(own, [person], { status: "OPEN", caseId }, 50)).map((entry) => entry.reminder.id),
  )
    .toEqual([saved.id]);
  expect(await reminders.sweep(own, "2999-02-01T12:00:01Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-02-01T12:00:01Z", 10, 0);
  const event = ReminderEventSchema.parse(JSON.parse(notice?.body ?? ""));
  expect(event.payload).toMatchObject({
    assigneeId: personId,
    insistUntilConfirmed: true,
    recipient,
    caseId,
  });
});

it("carries the recipient and the case on to the next occurrence of a recurring Reminder", async () =>
{
  const own = freshScope();
  const caseId = randomUUID();
  const reminder = await save(person, {
    recipient: { address: "x" },
    caseId,
    dueDate: "2999-03-01",
    alerts: [],
    recurrence: { frequency: "DAILY", interval: 1 },
  }, own);
  const done = await reminders.complete(own, [person], reminder.id, "2026-12-19", recipients);
  expect(done.next?.recipient).toEqual({ address: "x" });
  expect(done.next?.caseId).toBe(caseId);
});

it("keeps whether the work is going on next to its link, through closing, reopening, and the next occurrence", async () =>
{
  const own = freshScope();
  const caseId = randomUUID();
  const reminder = await save(person, {
    dueDate: "2999-03-01",
    alerts: [],
    recurrence: { frequency: "DAILY", interval: 1 },
  }, own);
  expect(reminder.caseOpen).toBe(false);
  const linked = await reminders.save(own, [person], reminder.withWork(caseId), recipients);
  expect([linked.caseId, linked.caseOpen]).toEqual([caseId, true]);
  const closed = await reminders.save(own, [person], linked.withWorkOpen(false), recipients);
  expect([closed.caseId, closed.caseOpen, closed.completedAt]).toEqual([caseId, false, null]);
  const reopened = await reminders.save(own, [person], closed.withWorkOpen(true), recipients);
  expect([reopened.caseId, reopened.caseOpen]).toEqual([caseId, true]);
  const done = await reminders.complete(own, [person], reopened.id, "2026-12-19", recipients);
  expect(done.reminder.completedAt).not.toBeNull();
  expect([done.next?.caseId, done.next?.caseOpen]).toEqual([caseId, true]);
});

it("takes the platform's ids as text, so a call made directly and one made through the Runtime see the same rows", async () =>
{
  const text: ReminderScope = {
    platformId: "acme-app",
    tenantId: `customer ${randomUUID()}`,
    agentId: `agent ${randomUUID()}`,
  };
  const owner: ReminderOwner = { id: "person-ünï-42", kind: "PERSON" };
  const recipientsText: readonly ReminderRecipient[] = [
    { ownerId: owner.id, recipientId: owner.id, timeZone: "America/Sao_Paulo" },
  ];
  const list = await reminders.listNamed(text, owner, "Casa");
  const saved = await reminders.save(
    text,
    [owner],
    Reminder.create(list.id, content({ assigneeId: "user:7", alerts: [] }), "user:7", created),
    recipientsText,
  );
  // A second caller, with its own connection, names the same text ids and reads the same rows.
  const other = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("reminders") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  try
  {
    const through = new PostgreSqlReminders(other);
    const found = await through.read({ ...text }, [{ ...owner }], saved.id);
    expect(found?.reminder).toEqual(saved);
    expect(found?.list.ownerId).toBe("person-ünï-42");
    expect(found?.reminder.assigneeId).toBe("user:7");
    expect(await through.read({ ...text, agentId: "other" }, [owner], saved.id)).toBeNull();
  }
  finally
  {
    await other.destroy();
  }
});

it("refuses an empty id or one that is too long, and never asks for a uuid", async () =>
{
  const owner: ReminderOwner = { id: "x", kind: "PERSON" };
  await expect(reminders.lists({ platformId: "", tenantId: "c", agentId: "t" }, [owner])).rejects.toThrow();
  await expect(reminders.lists({ platformId: "a", tenantId: "", agentId: "t" }, [owner])).rejects.toThrow();
  await expect(reminders.lists({ platformId: "a", tenantId: "c", agentId: "t".repeat(201) }, [owner])).rejects
    .toThrow();
  await expect(reminders.listNamed(scope, { id: "", kind: "PERSON" }, "Casa")).rejects.toThrow();
  await expect(reminders.listNamed(scope, { id: "o".repeat(201), kind: "PERSON" }, "Casa")).rejects.toThrow();
  expect((await reminders.listNamed(scope, { id: "not-a-uuid", kind: "PERSON" }, "Casa")).ownerId).toBe(
    "not-a-uuid",
  );
});

it("refuses a recipient larger than the contract allows for opaque JSON, in the store and in the table", async () =>
{
  const big = { note: "x".repeat(17 * 1024) };
  const refused = async (): Promise<void> =>
  {
    const list = await reminders.listNamed(scope, person, "Grande");
    await reminders.save(
      scope,
      [person],
      Reminder.create(list.id, content({ recipient: big }), personId, created),
      recipients,
    );
  };
  await expect(refused()).rejects.toThrow();
  const small = await save(person, { recipient: { note: "x".repeat(1024) } });
  expect(small.recipient).toEqual({ note: "x".repeat(1024) });
  await expect(admin.query(
    "UPDATE reminder SET recipient = $1::jsonb WHERE id = $2",
    [JSON.stringify(big), small.id],
  )).rejects.toThrow(/reminder_recipient_size_check/u);
});

it("offers a pending item once, rewrites it while it waits to be delivered and offers anew after it was delivered", async () =>
{
  const own = freshScope();
  const offer = {
    senderId: "sender-1",
    groupId: "group-1",
    title: "Voltar ao lead",
    status: null,
    listName: "Pendências",
  };
  expect(await reminders.offer(own, { ...offer, sourceMessageId: "message-1" })).toBe(true);
  expect(await reminders.offer(own, { ...offer, sourceMessageId: "message-2", title: "Voltar ao lead João" }))
    .toBe(true);
  expect(await reminders.offer(own, { ...offer, sourceMessageId: "message-2", title: "Outra vez" })).toBe(
    true,
  );
  const waiting = await reminders.noticesDue(own, "2999-01-01T00:00:00Z", 10, 0);
  expect(waiting).toHaveLength(1);
  const event = ReminderEventSchema.parse(JSON.parse(waiting[0]?.body ?? ""));
  expect(event.event).toBe("reminder.offered");
  expect(event.payload).toMatchObject({
    sourceMessageId: "message-1",
    title: "Voltar ao lead João",
    senderId: "sender-1",
  });
  await reminders.noticeAttempted(own, waiting[0]?.id ?? "", true, "2999-01-01T00:00:00Z", null, defaultZone);
  expect(await reminders.offer(own, { ...offer, sourceMessageId: "message-3" })).toBe(true);
  expect(await reminders.noticesDue(own, "2999-01-01T00:00:00Z", 10, 0)).toHaveLength(1);
});

it("keeps the group's one alert at its creator's zone, whoever joins, leaves or completes, and works an assignee's out again when the members or a zone change", async () =>
{
  const told: ReminderScope = { platformId: randomUUID(), tenantId: randomUUID(), agentId: randomUUID() };
  const lisbon = "Europe/Lisbon";
  const sao = "America/Sao_Paulo";
  await reminders.noteCaller(told, { personId: memberId, timeZone: lisbon }, defaultZone);
  await reminders.noteCaller(told, { personId, groupId, groupMemberIds: [personId, memberId] }, defaultZone);
  const owners: readonly ReminderOwner[] = [group];
  const list = await reminders.listNamed(told, group, "Casa");
  const kept = await reminders.recipients(told, owners, personId, defaultZone);
  expect(kept.map((item) => [item.recipientId, item.timeZone]).sort()).toEqual([
    [groupId, sao],
    [memberId, lisbon],
    [personId, sao],
  ].sort());
  // The one who set the time is in Lisbon and the one who completes it is in São Paulo.
  const shared = await reminders.save(
    told,
    owners,
    Reminder.create(
      list.id,
      content({ recurrence: { frequency: "DAILY", interval: 1 } }),
      memberId,
      created,
    ),
    kept,
  );
  const assigned = await reminders.save(
    told,
    owners,
    Reminder.create(list.id, content({ assigneeId: memberId }), personId, created),
    kept,
  );
  const window = { start: "2999-01-05T00:00:00Z", end: "2999-01-07T00:00:00Z" };
  const due = async (reminderId: string) =>
    (await reminders.alertsDue(told, owners, window)).filter((alert) => alert.reminderId === reminderId)
      .map((alert) => [alert.recipientId, alert.dueAt]);
  expect(await due(shared.id)).toEqual([[groupId, "2999-01-05T09:00:00.000Z"]]);
  expect(await due(assigned.id)).toEqual([[groupId, "2999-01-05T09:00:00.000Z"]]);
  // Another member's zone, or a member who leaves, moves nothing of the group's; the assignee who left has no alert.
  await reminders.noteCaller(told, {
    personId,
    timeZone: "America/Manaus",
    groupId,
    groupMemberIds: [personId],
  }, defaultZone);
  expect(await due(shared.id)).toEqual([[groupId, "2999-01-05T09:00:00.000Z"]]);
  expect(await due(assigned.id)).toEqual([]);
  await reminders.noteCaller(told, { personId, groupId, groupMemberIds: [personId, memberId] }, defaultZone);
  expect(await due(assigned.id)).toEqual([[groupId, "2999-01-05T09:00:00.000Z"]]);
  // The creator's own zone changes: the group's alert follows it, as the assignee's does (Madrid is an hour ahead of Lisbon).
  await reminders.noteCaller(told, { personId: memberId, timeZone: "Europe/Madrid" }, defaultZone);
  expect(await due(shared.id)).toEqual([[groupId, "2999-01-05T08:00:00.000Z"]]);
  expect(await due(assigned.id)).toEqual([[groupId, "2999-01-05T08:00:00.000Z"]]);
  const { next } = await reminders.complete(
    told,
    owners,
    shared.id,
    "2999-01-05",
    await reminders.recipients(told, owners, personId, defaultZone),
  );
  expect(await due(next?.id ?? "")).toEqual([[groupId, "2999-01-06T08:00:00.000Z"]]);
  await reminders.noteCaller(told, { personId, groupId, groupMemberIds: [personId] }, defaultZone);
  // Not told: what is kept stays. Told none: the group has none, and the actor alone is the recipient.
  await reminders.noteCaller(told, { personId }, defaultZone);
  expect((await reminders.recipients(told, owners, memberId, defaultZone)).map((item) => item.recipientId))
    .toEqual([
      groupId,
      personId,
    ]);
  await reminders.noteCaller(told, { personId, groupId, groupMemberIds: [] }, defaultZone);
  expect((await reminders.recipients(told, owners, memberId, defaultZone)).map((item) => item.recipientId))
    .toEqual([
      groupId,
      memberId,
    ]);
});

it("keeps what it is told apart by platform and agent, and erases it with the person", async () =>
{
  const first: ReminderScope = { platformId: randomUUID(), tenantId: randomUUID(), agentId: randomUUID() };
  const second: ReminderScope = {
    platformId: randomUUID(),
    tenantId: first.tenantId,
    agentId: first.agentId,
  };
  await reminders.noteCaller(first, {
    personId,
    timeZone: "Europe/Lisbon",
    groupId,
    groupMemberIds: [personId],
  }, "UTC");
  expect((await reminders.recipients(second, [group], memberId, "UTC")).map((item) => item.recipientId))
    .toEqual([groupId, memberId]);
  expect((await reminders.recipients(second, [person], memberId, "UTC")).map((item) => item.timeZone))
    .toEqual(["UTC"]);
  expect((await reminders.recipients(first, [person], memberId, "UTC")).map((item) => item.timeZone))
    .toEqual(["Europe/Lisbon"]);
  await reminders.erasePerson(first, personId);
  expect((await reminders.recipients(first, [group], memberId, "UTC")).map((item) => item.recipientId))
    .toEqual([groupId, memberId]);
});

it("keeps two customers of a platform apart when their agents have the same id, erasing included", async () =>
{
  const first = freshScope();
  const second: ReminderScope = { ...first, tenantId: randomUUID() };
  const due = { alerts: [{ kind: "AT", at: "2999-09-01T09:00", insistUntilConfirmed: false }] } as const;
  const saved = new Map<ReminderScope, Reminder>();
  for (const own of [first, second])
  {
    // The same person, group, list name and time zone kept twice: none of them collides with the other customer's.
    await reminders.noteCaller(own, {
      personId,
      timeZone: own === first ? "Europe/Lisbon" : "Asia/Tokyo",
      groupId,
      groupMemberIds: own === first ? [personId] : [personId, memberId],
    }, "UTC");
    saved.set(own, await save(person, due, own));
  }
  const zoneOf = async (own: ReminderScope) =>
    (await reminders.recipients(own, [person], personId, "UTC")).map((item) => item.timeZone);
  expect([await zoneOf(first), await zoneOf(second)]).toEqual([["Europe/Lisbon"], ["Asia/Tokyo"]]);
  for (const [own, other] of [[first, second], [second, first]] as const)
  {
    const id = saved.get(other)?.id ?? "";
    expect(await reminders.read(own, [person], id)).toBeNull();
    expect(await reminders.lists(own, [person])).toHaveLength(1);
  }
  const scopes = async () =>
    (await reminders.scopesDue("2999-09-01T23:00:00Z")).filter((item) => item.agentId === first.agentId)
      .map((item) => item.tenantId).sort();
  expect(await scopes()).toEqual([first.tenantId, second.tenantId].sort());
  expect(await reminders.sweep(first, "2999-09-01T23:00:00Z", 100)).toBe(1);
  expect(await reminders.noticesDue(second, "2999-09-01T23:00:00Z", 10, 0)).toEqual([]);
  const [notice] = await reminders.noticesDue(first, "2999-09-01T23:00:00Z", 10, 0);
  expect(ReminderEventSchema.parse(JSON.parse(notice?.body ?? "{}"))).toMatchObject({
    externalTenantId: first.tenantId,
    externalAgentId: first.agentId,
  });

  await reminders.erasePerson(first, personId);
  expect(await reminders.lists(first, [person])).toEqual([]);
  expect(await reminders.lists(second, [person])).toHaveLength(1);
  expect(await zoneOf(second)).toEqual(["Asia/Tokyo"]);
  expect(await reminders.eraseAgent(first)).toBeGreaterThanOrEqual(0);
  expect(await scopes()).toEqual([second.tenantId]);
  expect((await reminders.read(second, [person], saved.get(second)?.id ?? ""))?.reminder.title)
    .toBe(saved.get(second)?.title);
  await reminders.eraseAgent(second);
  expect(await scopes()).toEqual([]);
});

it("moves a Reminder's alerts to whom its new list reaches (REM-007)", async () =>
{
  const own = freshScope();
  const reminder = await save(person, {
    dueDate: "2999-06-10",
    alerts: [{ kind: "AT", at: "2999-06-10T09:00", insistUntilConfirmed: false }],
  }, own);
  const window = { start: "2999-06-01T00:00:00Z", end: "2999-07-01T00:00:00Z" };
  const owners = [person, group];
  const whom = async () =>
    (await reminders.alertsDue(own, owners, window)).filter((item) => item.reminderId === reminder.id)
      .map((item) => item.recipientId).sort();
  expect(await whom()).toEqual([personId]);
  const shared = await reminders.listNamed(own, group, "Casa");
  await reminders.save(
    own,
    owners,
    reminder.edit(
      shared.id,
      content({
        dueDate: "2999-06-10",
        alerts: [{ kind: "AT", at: "2999-06-10T09:00", insistUntilConfirmed: false }],
      }),
    ),
    recipients,
  );
  expect(await whom()).toEqual([groupId]);
});

it("writes a notice from the Reminder as it is now, edited or not since its alert was scheduled (REM-044)", async () =>
{
  const own = freshScope();
  const reminder = await save(person, {
    title: "Antes da edição",
    dueDate: "2999-10-01",
    alerts: [{ kind: "AT", at: "2999-10-01T09:00", insistUntilConfirmed: false }],
  }, own);
  await reminders.save(
    own,
    [person],
    reminder.edit(
      reminder.listId,
      content({
        title: "Depois da edição",
        dueDate: "2999-10-01",
        alerts: [{ kind: "AT", at: "2999-10-01T09:00", insistUntilConfirmed: false }],
      }),
    ),
    recipients,
  );
  expect(await reminders.sweep(own, "2999-10-01T12:00:01Z", 100)).toBe(1);
  const [notice] = await reminders.noticesDue(own, "2999-10-01T12:00:01Z", 10, 0);
  expect(ReminderEventSchema.parse(JSON.parse(notice?.body ?? "")).payload).toMatchObject({
    title: "Depois da edição",
  });
});

it("keeps the assignee on the next occurrence of a recurring Reminder (REM-020)", async () =>
{
  const own = freshScope();
  const reminder = await save(
    group,
    {
      dueDate: "2999-07-10",
      dueTime: null,
      alerts: [],
      recurrence: { frequency: "DAILY", interval: 1 },
      assigneeId: memberId,
    },
    own,
    "Compras",
  );
  const { next } = await reminders.complete(own, [group], reminder.id, "2026-12-19", recipients);
  expect(next?.assigneeId).toBe(memberId);
  expect(next?.dueDate).toBe("2999-07-11");
});

it("keeps a fired WHEN_TALKING alert fired through an edit, waits anew for a changed target, stops when completed and waits anew in the next occurrence (REM-015)", async () =>
{
  const own = freshScope();
  const first = randomUUID();
  const second = randomUUID();
  const talking = (target: string) => [{
    kind: "WHEN_TALKING" as const,
    targetPersonId: target,
    targetName: "Carlos",
    insistUntilConfirmed: false,
  }];
  const waitingFor = async (target: string) =>
    (await reminders.talkAlertsWaiting(own, [person], { personId: target, providerId: null }))
      .map((item) => item.reminderId);
  const reminder = await save(person, { dueDate: null, dueTime: null, alerts: talking(first) }, own);
  expect(await waitingFor(first)).toEqual([reminder.id]);
  await admin.query("UPDATE reminder_talk_alert SET fired_at = now() WHERE reminder_id = $1", [
    reminder.id,
  ]);
  expect(await waitingFor(first)).toEqual([]);
  // An edit that leaves the alert as it was does not bring it back.
  await reminders.save(
    own,
    [person],
    reminder.edit(
      reminder.listId,
      content({ title: "Outro título", dueDate: null, dueTime: null, alerts: talking(first) }),
    ),
    recipients,
  );
  expect(await waitingFor(first)).toEqual([]);
  // A changed target waits, and fires, anew.
  await reminders.save(
    own,
    [person],
    reminder.edit(reminder.listId, content({ dueDate: null, dueTime: null, alerts: talking(second) })),
    recipients,
  );
  expect(await waitingFor(second)).toEqual([reminder.id]);
  await reminders.complete(own, [person], reminder.id, "2026-12-19", recipients);
  expect(await waitingFor(second)).toEqual([]);
  const repeating = await save(person, {
    dueDate: "2999-08-01",
    dueTime: null,
    alerts: talking(first),
    recurrence: { frequency: "DAILY", interval: 1 },
  }, own);
  expect(await waitingFor(first)).toEqual([repeating.id]);
  const { next } = await reminders.complete(own, [person], repeating.id, "2026-12-19", recipients);
  expect(await waitingFor(first)).toEqual([next?.id]);
});

it("asks once when two inputs of a burst offer at the same time (REM-041)", async () =>
{
  const own = freshScope();
  const offer = {
    senderId: personId,
    groupId,
    title: "Voltar ao lead",
    status: null,
    listName: "Pendências",
  };
  await Promise.all([
    reminders.offer(own, { ...offer, sourceMessageId: "burst-1" }),
    reminders.offer(own, { ...offer, sourceMessageId: "burst-2", title: "Voltar ao lead João" }),
  ]);
  expect(await reminders.noticesDue(own, "2999-01-01T00:00:00Z", 10, 0)).toHaveLength(1);
});

it("finds Reminders by list, status, due range and words of the title or notes, each with its list (REM-032)", async () =>
{
  const own = freshScope();
  const shopping = await save(
    person,
    { title: "Comprar leite", notes: "integral", dueDate: "2999-05-02", dueTime: null, alerts: [] },
    own,
    "Compras",
  );
  await save(
    person,
    { title: "Pagar luz", notes: null, dueDate: "2999-05-20", dueTime: null, alerts: [] },
    own,
    "Casa",
  );
  const done = await save(
    person,
    { title: "Comprar pão", dueDate: null, dueTime: null, alerts: [] },
    own,
    "Compras",
  );
  await reminders.complete(own, [person], done.id, "2026-12-19", recipients);
  const titles = async (filter: Parameters<typeof reminders.find>[2]) =>
    (await reminders.find(own, [person], filter, 50)).map((entry) => entry.reminder.title).sort();
  expect(await titles({ status: "ALL" })).toEqual(["Comprar leite", "Comprar pão", "Pagar luz"]);
  expect(await titles({ status: "OPEN" })).toEqual(["Comprar leite", "Pagar luz"]);
  expect(await titles({ status: "COMPLETED" })).toEqual(["Comprar pão"]);
  expect(await titles({ status: "ALL", listId: shopping.listId })).toEqual(["Comprar leite", "Comprar pão"]);
  expect(await titles({ status: "OPEN", dueFrom: "2999-05-10", dueTo: "2999-05-31" })).toEqual(["Pagar luz"]);
  expect(await titles({ status: "ALL", text: "INTEGRAL" })).toEqual(["Comprar leite"]);
  expect((await reminders.find(own, [person], { status: "ALL", text: "pão" }, 50))[0]?.list.name).toBe(
    "Compras",
  );
});

it("cancels the alerts of a Reminder when it is completed or deleted, and of its subtasks (REM-031)", async () =>
{
  const own = freshScope();
  const parent = await save(person, { title: "Mudança", dueDate: null, dueTime: null, alerts: [] }, own);
  const sub = await reminders.save(
    own,
    [person],
    Reminder.create(
      parent.listId,
      content({
        title: "Caixas",
        parentReminderId: parent.id,
        dueDate: "2999-11-10",
        alerts: [{ kind: "AT", at: "2999-11-10T09:00", insistUntilConfirmed: false }],
      }),
      personId,
      created,
    ),
    recipients,
  );
  const window = { start: "2999-11-01T00:00:00Z", end: "2999-12-01T00:00:00Z" };
  expect((await reminders.alertsDue(own, [person], window)).some((item) => item.reminderId === sub.id)).toBe(
    true,
  );
  await reminders.delete(own, [person], parent.id);
  expect(await reminders.alertsDue(own, [person], window)).toEqual([]);
});

it("fires the alerts waiting for whom the person talked with once each, only the person's own, and tells the platform in a notice (REM-013)", async () =>
{
  const own = freshScope();
  const provider = randomUUID();
  const colleague = randomUUID();
  const talking = [
    {
      kind: "WHEN_TALKING" as const,
      targetProviderId: provider,
      targetName: "Mecânico",
      insistUntilConfirmed: false,
    },
    {
      kind: "WHEN_TALKING" as const,
      targetPersonId: colleague,
      targetName: "Carlos",
      insistUntilConfirmed: false,
    },
  ];
  const reminder = await save(person, {
    title: "Falar do orçamento",
    dueDate: null,
    dueTime: null,
    alerts: talking,
  }, own);
  expect(await reminders.fireTalkAlerts(own, memberId, { personId: null, providerId: provider }, null))
    .toEqual([]);
  expect(
    await reminders.fireTalkAlerts(otherAgent, personId, { personId: null, providerId: provider }, null),
  )
    .toEqual([]);
  const fired = await reminders.fireTalkAlerts(own, personId, { personId: null, providerId: provider }, null);
  expect(fired.map(({ noticeId: _notice, ...rest }) => rest)).toEqual([{
    reminderId: reminder.id,
    alertIndex: 0,
    title: "Falar do orçamento",
    targetName: "Mecânico",
  }]);
  expect(await reminders.fireTalkAlerts(own, personId, { personId: null, providerId: provider }, null))
    .toEqual([]);
  const [notice] = await reminders.noticesDue(own, "2999-01-01T00:00:00Z", 10, 0);
  const event = ReminderEventSchema.parse(JSON.parse(notice?.body ?? ""));
  expect(event.id).toBe(fired[0]?.noticeId);
  expect(event.event).toBe("reminder.talk_alert_fired");
  expect(event.payload).toMatchObject({
    reminderId: reminder.id,
    recipientId: personId,
    idempotencyKey: `reminder-talk:${reminder.id}:0:${personId}:${provider}`,
  });
  // The other alert still waits, for the person it names.
  expect(
    (await reminders.fireTalkAlerts(own, personId, { personId: colleague, providerId: null }, null)).map((
      item,
    ) => item.alertIndex),
  )
    .toEqual([1]);
});

it("can assign only a member of the group that owns the list, and nobody on a personal list, and a next occurrence keeps its assignee only while it can still be assigned (REM-024, REM-020)", async () =>
{
  const own = freshScope();
  const personal = await reminders.listNamed(own, person, "Pessoal");
  const shared = await reminders.listNamed(own, group, "Compras");
  expect(await reminders.canAssign(own, personal.id, memberId)).toBe(false);
  // No members told: any assignee is accepted on a group's list.
  expect(await reminders.canAssign(own, shared.id, memberId)).toBe(true);
  await reminders.noteCaller(own, { personId, groupId, groupMemberIds: [personId] }, "America/Sao_Paulo");
  expect(await reminders.canAssign(own, shared.id, personId)).toBe(true);
  expect(await reminders.canAssign(own, shared.id, memberId)).toBe(false);
  expect(await reminders.canAssign(otherAgent, shared.id, personId)).toBe(false);
  const repeating = await reminders.save(
    own,
    [group],
    Reminder.create(
      shared.id,
      content({
        dueDate: "2999-09-10",
        dueTime: null,
        alerts: [],
        recurrence: { frequency: "DAILY", interval: 1 },
        assigneeId: memberId,
      }),
      personId,
      created,
    ),
    recipients,
  );
  const { next } = await reminders.complete(own, [group], repeating.id, "2026-12-19", recipients);
  expect(next?.assigneeId).toBeNull();
});

it("keeps one notice telling the platform a Reminder was assigned, and none for a Reminder with no assignee (REM-026)", async () =>
{
  const own = freshScope();
  const assigned = await save(
    group,
    { title: "Comprar leite", dueDate: "2999-09-10", assigneeId: memberId },
    own,
  );
  const free = await save(group, { title: "Sem dono" }, own);
  expect(await reminders.notifyAssignee(own, free.id)).toBe(false);
  expect(await reminders.notifyAssignee(own, assigned.id)).toBe(true);
  const [notice] = await reminders.noticesDue(own, "2999-01-01T00:00:00Z", 10, 0);
  const event = ReminderEventSchema.parse(JSON.parse(notice?.body ?? ""));
  expect(event.event).toBe("reminder.assigned");
  expect(event.payload).toMatchObject({
    reminderId: assigned.id,
    assigneeId: memberId,
    assignedById: personId,
    title: "Comprar leite",
    dueDate: "2999-09-10",
    idempotencyKey: `reminder-assigned:${assigned.id}:${memberId}`,
    groupId,
    alertsInPrivate: false,
  });
});

it("alerts only the creator of a delegated Reminder, whoever else the list reaches, and the group for an ordinary one (REM-027)", async () =>
{
  const own = freshScope();
  const alerts = [{ kind: "AT" as const, at: "2999-04-10T09:00", insistUntilConfirmed: false }];
  const delegated = await save(group, {
    title: "Para o Zé",
    dueDate: null,
    dueTime: null,
    alerts,
    recipient: { name: "Zé" },
  }, own);
  const ordinary = await save(group, { title: "Do grupo", dueDate: null, dueTime: null, alerts }, own);
  const window = { start: "2999-04-01T00:00:00Z", end: "2999-05-01T00:00:00Z" };
  const due = await reminders.alertsDue(own, [group], window);
  expect(due.filter((item) => item.reminderId === delegated.id).map((item) => item.recipientId)).toEqual([
    personId,
  ]);
  expect(due.filter((item) => item.reminderId === ordinary.id).map((item) => item.recipientId)).toEqual([
    groupId,
  ]);
});

it("in a group, fires every waiting member except the talker, once each, and a provider still fires only the caller (REM-013)", async () =>
{
  const own = freshScope();
  const third = randomUUID();
  await reminders.noteCaller(
    own,
    { personId, groupId, groupMemberIds: [personId, memberId, third] },
    "America/Sao_Paulo",
  );
  const waiting = [{
    kind: "WHEN_TALKING" as const,
    targetPersonId: personId,
    targetName: "Ana",
    insistUntilConfirmed: false,
  }];
  const byMember = await reminders.save(
    own,
    [person],
    Reminder.create(
      (await reminders.listNamed(own, person, "A")).id,
      content({ dueDate: null, dueTime: null, alerts: waiting }),
      memberId,
      created,
    ),
    recipients,
  );
  const byTalker = await save(
    person,
    { title: "Do próprio", dueDate: null, dueTime: null, alerts: waiting },
    own,
  );
  const talked = { personId, providerId: null };
  const fired = await reminders.fireTalkAlerts(own, personId, talked, groupId);
  expect(fired.map((item) => item.reminderId)).toEqual([byMember.id]);
  expect(fired.map((item) => item.reminderId)).not.toContain(byTalker.id);
  expect(await reminders.fireTalkAlerts(own, personId, talked, groupId)).toEqual([]);
  expect(await reminders.fireTalkAlerts(own, memberId, talked, null)).toEqual([]);
});

it("in a group, a call with no actor fires another member's waiting alert once, and not the talker's own (REM-013)", async () =>
{
  const own = freshScope();
  await reminders.noteCaller(
    own,
    { personId, groupId, groupMemberIds: [personId, memberId] },
    "America/Sao_Paulo",
  );
  const waiting = [{
    kind: "WHEN_TALKING" as const,
    targetPersonId: personId,
    targetName: "Ana",
    insistUntilConfirmed: false,
  }];
  const byMember = await reminders.save(
    own,
    [person],
    Reminder.create(
      (await reminders.listNamed(own, person, "A")).id,
      content({ dueDate: null, dueTime: null, alerts: waiting }),
      memberId,
      created,
    ),
    recipients,
  );
  const byTalker = await save(
    person,
    { title: "Do próprio", dueDate: null, dueTime: null, alerts: waiting },
    own,
  );
  const talked = { personId, providerId: null };
  const fired = await reminders.fireTalkAlerts(own, "", talked, groupId);
  expect(fired.map((item) => item.reminderId)).toEqual([byMember.id]);
  expect(fired.map((item) => item.reminderId)).not.toContain(byTalker.id);
  expect(await reminders.fireTalkAlerts(own, "", talked, groupId)).toEqual([]);
});

it("in a group's work, a provider talking fires every waiting member, and without the group only the caller (REM-013)", async () =>
{
  const own = freshScope();
  const provider = randomUUID();
  const outsider = randomUUID();
  await reminders.noteCaller(
    own,
    { personId, groupId, groupMemberIds: [personId, memberId] },
    "America/Sao_Paulo",
  );
  const waiting = [{
    kind: "WHEN_TALKING" as const,
    targetProviderId: provider,
    targetName: "Mecânico",
    insistUntilConfirmed: false,
  }];
  const mine = await save(person, { title: "Meu", dueDate: null, dueTime: null, alerts: waiting }, own);
  const theirs = await reminders.save(
    own,
    [person],
    Reminder.create(
      (await reminders.listNamed(own, person, "B")).id,
      content({ dueDate: null, dueTime: null, alerts: waiting }),
      memberId,
      created,
    ),
    recipients,
  );
  const alone = await reminders.fireTalkAlerts(own, personId, { personId: null, providerId: provider }, null);
  expect(alone.map((item) => item.reminderId)).toEqual([mine.id]);
  const everyone = await reminders.fireTalkAlerts(
    own,
    outsider,
    { personId: null, providerId: provider },
    groupId,
  );
  expect(everyone.map((item) => item.reminderId)).toEqual([theirs.id]);
});

/** Keeps `count` notices waiting for the scope, each of a different pending item. */
async function keepNotices(own: ReminderScope, count: number): Promise<void>
{
  for (let index = 0; index < count; index += 1)
  {
    expect(
      await reminders.offer(own, {
        senderId: "sender-1",
        groupId: `group-${String(index)}`,
        title: `Item ${String(index)}`,
        status: null,
        listName: "Pending",
        sourceMessageId: `claim-${String(index)}`,
      }),
    ).toBe(true);
  }
}

it("hands each notice to one sweep only: claims at the same time are disjoint, and sending twice at once sends each notice once", async () =>
{
  const own = freshScope();
  await keepNotices(own, 6);
  const now = "2999-03-01T12:00:00Z";
  const claims = await Promise.all([
    reminders.noticesDue(own, now, 4, 120),
    reminders.noticesDue(own, now, 4, 120),
  ]);
  const ids = claims.flat().map((notice) => notice.id);
  expect(ids).toHaveLength(6);
  expect(new Set(ids).size).toBe(6);
  expect(await reminders.noticesDue(own, now, 10, 120)).toEqual([]);
  // Whole sweeps over six more notices, at the same time: each notice goes out once.
  const second = freshScope();
  await keepNotices(second, 6);
  const sent: string[] = [];
  const send: ReminderNoticeSender = async (notice) =>
  {
    await Promise.resolve();
    sent.push(notice.id);
    return { delivery: { failure: null, status: 200 }, retryAt: null };
  };
  const at = new Date(now);
  await Promise.all([
    sendDueNotices(reminders, second, send, at, 3, defaultZone),
    sendDueNotices(reminders, second, send, at, 3, defaultZone),
  ]);
  expect(sent).toHaveLength(6);
  expect(new Set(sent).size).toBe(6);
});

it("gives a claimed notice back after its lease when the sweep died, and counts no attempt for the claim", async () =>
{
  const own = freshScope();
  await keepNotices(own, 1);
  const [claimed] = await reminders.noticesDue(own, "2999-03-02T12:00:00Z", 10, 120);
  expect(claimed?.attempts).toBe(0);
  // The sweep is gone: before the lease ends nobody else takes it, and after it the notice is there, with no attempt counted.
  expect(await reminders.noticesDue(own, "2999-03-02T12:01:59Z", 10, 120)).toEqual([]);
  const back = await reminders.noticesDue(own, "2999-03-02T12:02:01Z", 10, 120);
  expect(back.map((notice) => notice.id)).toEqual([claimed?.id]);
  expect(back[0]?.attempts).toBe(0);
  // A failed attempt counts once, however many times the notice was claimed, and sets its own time for the next one.
  await reminders.noticeAttempted(
    own,
    claimed?.id ?? "",
    false,
    "2999-03-02T12:02:02Z",
    "2999-03-02T12:12:02Z",
    defaultZone,
  );
  expect(await reminders.noticesDue(own, "2999-03-02T12:11:00Z", 10, 120)).toEqual([]);
  const retried = await reminders.noticesDue(own, "2999-03-02T12:12:03Z", 10, 120);
  expect(retried[0]?.attempts).toBe(1);
});

it("claims in small chunks: one sweep sends every notice, and one that dies holds only the chunk it was sending", async () =>
{
  const own = freshScope();
  await keepNotices(own, 5);
  const at = new Date("2999-03-03T12:00:00Z");
  const sent: string[] = [];
  const send: ReminderNoticeSender = async (notice) =>
  {
    await Promise.resolve();
    sent.push(notice.id);
    return { delivery: { failure: null, status: 200 }, retryAt: null };
  };
  expect(await sendDueNotices(reminders, own, send, at, 100, defaultZone, 2)).toBe(5);
  expect(new Set(sent).size).toBe(5);
  // A sweep that dies in its second chunk: that chunk stays claimed, and what it never claimed goes out at once.
  const next = freshScope();
  await keepNotices(next, 5);
  const dying: ReminderNoticeSender = async (notice) =>
  {
    await Promise.resolve();
    if (sent.length >= 7) throw new Error("the sweep died");
    sent.push(notice.id);
    return { delivery: { failure: null, status: 200 }, retryAt: null };
  };
  await expect(sendDueNotices(reminders, next, dying, at, 100, defaultZone, 2)).rejects.toThrow(
    "the sweep died",
  );
  const others: string[] = [];
  const rescue: ReminderNoticeSender = async (notice) =>
  {
    await Promise.resolve();
    others.push(notice.id);
    return { delivery: { failure: null, status: 200 }, retryAt: null };
  };
  expect(await sendDueNotices(reminders, next, rescue, at, 100, defaultZone, 2)).toBe(1);
  expect(sent.length + others.length).toBe(8);
  expect(new Set([...sent, ...others]).size).toBe(8);
});

/** The notices of a scope at a moment, as the application reads them. */
async function eventsDue(own: ReminderScope, at: string): Promise<readonly ReminderEvent[]>
{
  return (await reminders.noticesDue(own, at, 100, 0)).map((notice) =>
    ReminderEventSchema.parse(JSON.parse(notice.body))
  );
}

/** A Reminder with no due date and one alert, at a local moment. */
function alertAt(
  title: string,
  at: string,
  overrides: Partial<ReminderContent> = {},
  insistUntilConfirmed = false,
): Partial<ReminderContent>
{
  return {
    title,
    dueDate: null,
    dueTime: null,
    alerts: [{ kind: "AT", at, insistUntilConfirmed }],
    ...overrides,
  };
}

it("tells a person's Reminders due in the same minute in one notice, and one due in another minute alone (#201)", async () =>
{
  const own = freshScope();
  const water = await save(person, alertAt("Água", "2999-09-01T09:00", { notes: "2 litros" }), own);
  const bread = await save(person, alertAt("Pão", "2999-09-01T09:00"), own, "Compras");
  const later = await save(person, alertAt("Banco", "2999-09-01T09:01"), own);
  const others = await save(
    { id: memberId, kind: "PERSON" },
    alertAt("De outra pessoa", "2999-09-01T09:00"),
    own,
    "Lembretes",
    created,
    [{ ownerId: memberId, recipientId: memberId, timeZone: defaultZone }],
  );
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(4);
  const events = await eventsDue(own, "2999-09-01T14:00:00Z");
  expect(events).toHaveLength(3);
  const together = events.find((event) => event.event === "reminder.due_together");
  if (together === undefined) throw new Error("The notice is missing");
  expect(together.payload).toMatchObject({
    recipientId: personId,
    groupId: null,
    idempotencyKey: `reminder-together:${together.id}`,
  });
  // Each is told as it would be alone, with its own key.
  expect(new Map(together.payload.reminders.map((item) => [item.reminderId, item]))).toEqual(
    new Map([
      [water.id, expect.objectContaining({ title: "Água", notes: "2 litros", recipientId: personId })],
      [bread.id, expect.objectContaining({ title: "Pão", notes: null, listName: "Compras" })],
    ]),
  );
  expect(new Set(together.payload.reminders.map((item) => item.idempotencyKey)).size).toBe(2);
  const alone = events.flatMap((event) => event.event === "reminder.due" ? [event.payload.reminderId] : []);
  expect(new Set(alone)).toEqual(new Set([later.id, others.id]));
  // Nothing is told again.
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(0);
});

it("tells a Group's Reminders due in the same minute in one notice of the Group, apart from the private ones (#201)", async () =>
{
  const own = freshScope();
  const orphan = await save(group, alertAt("Sem responsável", "2999-09-01T09:00"), own);
  const assigned = await save(
    group,
    alertAt("Com responsável", "2999-09-01T09:00", { assigneeId: memberId }),
    own,
  );
  const mine = await save(person, alertAt("Pessoal", "2999-09-01T09:00"), own);
  const inPrivate = await save(
    group,
    alertAt("Em particular", "2999-09-01T09:00", { assigneeId: personId, alertsInPrivate: true }),
    own,
  );
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(4);
  const told = (await eventsDue(own, "2999-09-01T14:00:00Z")).flatMap((event) =>
    event.event === "reminder.due_together" ? [event.payload] : []
  );
  expect(told).toHaveLength(2);
  const inGroup = told.find((payload) => payload.groupId === groupId);
  expect(inGroup?.recipientId).toBeNull();
  expect(new Map(inGroup?.reminders.map((item) => [item.reminderId, [item.assigneeId, item.createdById]])))
    .toEqual(
      new Map([[orphan.id, [null, personId]], [assigned.id, [memberId, null]]]),
    );
  const toPerson = told.find((payload) => payload.recipientId === personId);
  expect(toPerson?.groupId).toBeNull();
  expect(new Map(toPerson?.reminders.map((item) => [item.reminderId, item.groupId]))).toEqual(
    new Map([[mine.id, null], [inPrivate.id, groupId]]),
  );
});

it("never puts a daily summary, or a Reminder written to someone outside, together with others (#201)", async () =>
{
  const own = freshScope();
  await save(person, alertAt("Um", "2999-09-01T09:00"), own);
  await save(person, alertAt("Dois", "2999-09-01T09:00"), own);
  const outside = { recipient: { phone: "+351000000000" } };
  await save(person, alertAt("Para fora", "2999-09-01T09:00", outside), own);
  await save(person, alertAt("Para fora também", "2999-09-01T09:00", outside), own);
  await save(person, {
    ...alertAt("Resumo", "2999-09-01T09:00"),
    dueDate: "2999-09-01",
    recurrence: { frequency: "DAILY", interval: 1 },
    dailySummary: true,
  }, own);
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(5);
  const events = await eventsDue(own, "2999-09-01T14:00:00Z");
  expect(events.map((event) => event.event).sort()).toEqual([
    "reminder.daily_summary_due",
    "reminder.due",
    "reminder.due",
    "reminder.due_together",
  ]);
  expect(events.flatMap((event) => event.event === "reminder.due_together" ? event.payload.reminders : []))
    .toHaveLength(2);
});

it("keeps a repetition for each insisting Reminder told together, and lists once one with two alerts in the minute (#201)", async () =>
{
  const own = freshScope();
  const first = await save(person, alertAt("Remédio", "2999-09-01T09:00", {}, true), own);
  const second = await save(person, alertAt("Conta", "2999-09-01T09:00", {}, true), own);
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(2);
  expect(
    duePayloads(await reminders.noticesDue(own, "2999-09-01T14:00:00Z", 10, 0)).map((item) =>
      item.insistUntilConfirmed
    ),
  ).toEqual([true, true]);
  expect(await waitingInsistences(own, first.id)).toHaveLength(1);
  expect(await waitingInsistences(own, second.id)).toHaveLength(1);
  // Moved to another moment, one repeats alone.
  expect(await reminders.insistAgain(own, second.id, personId, "2999-09-01T21:00", defaultZone)).toBe(true);
  expect((await waitingInsistences(own, first.id)).map((row) => row.dueAt.toISOString())).toEqual([
    "2999-09-02T12:00:00.000Z",
  ]);
  const apart = freshScope();
  const twice = await save(person, {
    ...alertAt("Duas vezes", "2999-09-01T09:00"),
    alerts: [
      { kind: "AT", at: "2999-09-01T09:00", insistUntilConfirmed: false },
      { kind: "AT", at: "2999-09-01T09:00", insistUntilConfirmed: true },
    ],
  }, apart);
  expect(await reminders.sweep(apart, "2999-09-01T14:00:00Z", 100)).toBe(2);
  const [event, ...rest] = await eventsDue(apart, "2999-09-01T14:00:00Z");
  expect(rest).toEqual([]);
  expect(event).toMatchObject({
    event: "reminder.due",
    payload: { reminderId: twice.id, insistUntilConfirmed: true },
  });
});

it("takes an erased Group's Reminders out of a notice that failed once, whose key stays, and drops a notice left with none (#201)", async () =>
{
  const own = freshScope();
  const doomed: ReminderOwner = { id: randomUUID(), kind: "GROUP" };
  const to = [
    ...recipients,
    { ownerId: doomed.id, recipientId: doomed.id, timeZone: defaultZone },
    { ownerId: doomed.id, recipientId: personId, timeZone: defaultZone },
  ];
  const saved = (owner: ReminderOwner, name: string, overrides: Partial<ReminderContent> = {}) =>
    save(owner, alertAt(name, "2999-09-01T09:00", overrides), own, "Lembretes", created, to);
  const members = { personId, groupId: doomed.id, groupMemberIds: [personId, memberId] };
  await reminders.noteCaller(own, members, defaultZone);
  await saved(doomed, "Do grupo, em particular", { assigneeId: personId, alertsInPrivate: true });
  const kept = await saved(person, "Pessoal");
  await saved(doomed, "Do grupo");
  await saved(doomed, "Do grupo também");
  expect(await reminders.sweep(own, "2999-09-01T14:00:00Z", 100)).toBe(4);
  const before = await eventsDue(own, "2999-09-01T14:00:00Z");
  expect(before.map((event) => event.event)).toEqual(["reminder.due_together", "reminder.due_together"]);
  for (const { id } of before)
  {
    await reminders.noticeAttempted(
      own,
      id,
      false,
      "2999-09-01T14:00:01Z",
      "2999-09-01T14:05:00Z",
      defaultZone,
    );
  }
  expect(await reminders.eraseGroup(own, doomed.id)).toBe(1);
  const [left, ...rest] = await eventsDue(own, "2999-09-01T14:05:00Z");
  expect(rest).toEqual([]);
  if (left?.event !== "reminder.due_together") throw new Error("The notice is missing");
  expect(left.payload.reminders.map((item) => item.reminderId)).toEqual([kept.id]);
  expect(left.payload.idempotencyKey).toBe(`reminder-together:${left.id}`);
  expect(before.map((event) => event.id)).toContain(left.id);
});

it("goes back from V20 with a notice for each Reminder that waited in one together, and touches no other (#201)", async () =>
{
  const own = freshScope();
  await save(person, alertAt("Um", "2999-09-01T09:00"), own);
  await save(person, alertAt("Dois", "2999-09-01T09:00"), own);
  await save(person, alertAt("Sozinho", "2999-09-01T10:00"), own);
  await reminders.sweep(own, "2999-09-01T14:00:00Z", 100);
  const before = await reminders.noticesDue(own, "2999-09-01T14:00:00Z", 10, 0);
  await admin.query(
    // It runs once V21 is undone, which agent-and-platform tests; here, with the columns as V21 names them.
    readFileSync(new URL("../way-back/V20/split-notices.sql", import.meta.url), "utf8")
      .replaceAll("tenant_id", "tenant_id, notice.agent_id").replaceAll("application_id", "platform_id")
      .replace(
        "INSERT INTO services_reminders.reminder_notice (id, platform_id, tenant_id, notice.agent_id,",
        "INSERT INTO services_reminders.reminder_notice (id, platform_id, tenant_id, agent_id,",
      )
      .replace("single.tenant_id, notice.agent_id", "single.tenant_id, single.agent_id"),
  );
  const after = await reminders.noticesDue(own, "2999-09-01T14:00:00Z", 10, 0);
  const events = after.map((notice) => ReminderEventSchema.parse(JSON.parse(notice.body)));
  expect(events.map((event) => event.event)).toEqual(["reminder.due", "reminder.due", "reminder.due"]);
  expect(events.map((event) => event.id)).toEqual(after.map((notice) => notice.id));
  const byKey = (notices: readonly ReminderNotice[]) =>
    new Map(duePayloads(notices).map((payload) => [payload.idempotencyKey, payload]));
  expect(byKey(after)).toEqual(byKey(before));
});
