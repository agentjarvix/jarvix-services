import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ReminderScope } from "../../../src/domain/repositories/reminder/i-reminder-repository.ts";
import { copyReminders } from "../../../src/infrastructure/reminder-copy/copy-reminders.ts";
import { assertCopyTargetDiffersFromSource } from "../../../src/infrastructure/reminder-copy/copy-target-guard.ts";
import {
  type DatabaseEnvironment,
  type EmptyDatabase,
  startDatabaseEnvironment,
  startEmptyDatabase,
} from "../support/database-environment.ts";

/** The tables of the previous Jarvix this copy reads, as its migrations V1, V92, V94, V95, V96 and V100 leave them. */
const previousJarvix = `
CREATE TABLE public.person (id uuid PRIMARY KEY, time_zone text);
CREATE TABLE public."group" (id uuid PRIMARY KEY);
CREATE TABLE public.group_member (group_id uuid NOT NULL, person_id uuid NOT NULL);
CREATE TABLE public.conversation (
  id uuid PRIMARY KEY,
  scope text NOT NULL,
  account_id uuid,
  chat_address text,
  owner_group_id uuid
);
CREATE TABLE public.reminder_list (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  owner_person_id uuid,
  owner_group_id uuid,
  sections text[] NOT NULL DEFAULT '{}',
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE public.reminder (
  id uuid PRIMARY KEY,
  list_id uuid NOT NULL,
  section text,
  title text NOT NULL,
  notes text,
  links text[] NOT NULL DEFAULT '{}',
  tags text[] NOT NULL DEFAULT '{}',
  priority text,
  flagged boolean NOT NULL DEFAULT false,
  parent_reminder_id uuid,
  due_date date,
  due_time time without time zone,
  alerts jsonb NOT NULL DEFAULT '[]',
  completed_at timestamp with time zone,
  created_by_person_id uuid,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  recurrence jsonb,
  daily_summary boolean NOT NULL DEFAULT false,
  assignee_person_id uuid,
  recipient_address text,
  recipient_account_id uuid,
  recipient_source_message_id uuid,
  case_id uuid
);
CREATE TABLE public."case" (id uuid PRIMARY KEY, status text NOT NULL);
CREATE TABLE public.reminder_talk_alert (
  reminder_id uuid NOT NULL,
  alert_index integer NOT NULL,
  recipient_person_id uuid NOT NULL,
  target_person_id uuid,
  target_provider_id uuid,
  fired_at timestamp with time zone,
  PRIMARY KEY (reminder_id, alert_index, recipient_person_id)
);
-- Not read by the copy; they hold what it must leave behind.
CREATE TABLE public.follow_up (id uuid PRIMARY KEY, source text NOT NULL, source_id uuid);
`;

interface CountRow
{
  readonly count: string;
}

interface AlertRow
{
  readonly recipient_id: string;
  readonly due_at: Date;
}

interface TalkRow
{
  readonly alert_index: number;
  readonly fired_at: Date | null;
}

interface ListRow
{
  readonly id: string;
  readonly owner_id: string;
  readonly owner_kind: string;
}

interface ParentRow
{
  readonly parent_reminder_id: string;
}

interface ReminderAlertRow extends AlertRow
{
  readonly reminder_id: string;
}

interface ReminderRow
{
  readonly id: string;
  readonly assignee_id: string | null;
  readonly created_by_id: string | null;
  readonly recipient: unknown;
  readonly case_id: string | null;
  readonly case_open: boolean;
  readonly due_time: string | null;
}

let environment: DatabaseEnvironment;
let sourceDatabase: EmptyDatabase;
let source: pg.Pool;
let target: pg.Pool;
let targetOwner: pg.Pool;

const scope: ReminderScope = { applicationId: randomUUID(), tenantId: randomUUID() };
const personId = randomUUID();
const memberId = randomUUID();
const groupId = randomUUID();
const chatlessGroupId = randomUUID();
const chatlessList = randomUUID();
const accountOfChat = randomUUID();
const chatAddress = "120363000000000001@g.us";
// The Runtime's `application_group_id` of a group with a chat: its account and chat address.
const groupApplicationId = `${accountOfChat}:${chatAddress}`;
const personalList = randomUUID();
const groupList = randomUUID();
const parentReminder = randomUUID();
const childReminder = randomUUID();
const groupReminder = randomUUID();
const talkReminder = randomUUID();
const doneReminder = randomUUID();
const caseId = randomUUID();
const accountId = randomUUID();
const messageId = randomUUID();
const providerId = randomUUID();

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  sourceDatabase = await startEmptyDatabase();
  source = new pg.Pool({ connectionString: sourceDatabase.url });
  target = new pg.Pool({ connectionString: environment.connectionUrl("reminders") });
  targetOwner = new pg.Pool({ connectionString: environment.connectionUrl("reminders_owner") });
  await source.query(previousJarvix);
  await source.query("INSERT INTO public.person (id, time_zone) VALUES ($1, NULL), ($2, 'Europe/Lisbon')", [
    personId,
    memberId,
  ]);
  await source.query(`INSERT INTO public."group" (id) VALUES ($1), ($2)`, [groupId, chatlessGroupId]);
  // The group's chat with the lowest id names it; a later chat of the same group does not.
  await source.query(
    `INSERT INTO public.conversation (id, scope, account_id, chat_address, owner_group_id) VALUES
      ('00000000-0000-7000-8000-000000000002', 'GROUP', gen_random_uuid(), 'later@g.us', $1),
      ('00000000-0000-7000-8000-000000000001', 'GROUP', $2, $3, $1),
      ('00000000-0000-7000-8000-000000000003', 'PRIVATE', gen_random_uuid(), 'private', $1)`,
    [groupId, accountOfChat, chatAddress],
  );
  await source.query("INSERT INTO public.group_member (group_id, person_id) VALUES ($1, $2), ($1, $3)", [
    groupId,
    personId,
    memberId,
  ]);
  await source.query(
    `INSERT INTO public.reminder_list (id, name, owner_person_id, owner_group_id, sections, created_at) VALUES
      ($1, 'Casa', $3, NULL, '{Feira}', '2026-11-01T10:00:00Z'),
      ($2, 'Compras', NULL, $4, '{}', '2026-11-02T10:00:00Z'),
      ($5, 'Sem chat', NULL, $6, '{}', '2026-11-03T10:00:00Z')`,
    [personalList, groupList, personId, groupId, chatlessList, chatlessGroupId],
  );
  await source.query(`INSERT INTO public."case" (id, status) VALUES ($1, 'OPEN')`, [caseId]);
  const insert =
    `INSERT INTO public.reminder (id, list_id, title, parent_reminder_id, due_date, due_time, alerts,
    completed_at, created_by_person_id, created_at, recurrence, daily_summary, assignee_person_id, recipient_address,
    recipient_account_id, recipient_source_message_id, case_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, '2026-11-03T10:00:00Z', $10::jsonb, $11, $12, $13, $14, $15, $16)`;
  // The subtask is inserted first on purpose: its id sorts before its parent's in no particular way.
  await source.query(insert, [
    childReminder,
    personalList,
    "Subtarefa",
    parentReminder,
    null,
    null,
    "[]",
    null,
    personId,
    null,
    false,
    null,
    null,
    null,
    null,
    null,
  ]);
  await source.query(insert, [
    parentReminder,
    personalList,
    "Pagar o condomínio",
    null,
    "2999-01-10",
    "09:00:00",
    JSON.stringify([
      { kind: "AT", at: "2999-01-09T09:00", insistUntilConfirmed: true },
      { kind: "BEFORE_DUE", offsetMinutes: 60, insistUntilConfirmed: false },
      { kind: "AT", at: "2020-01-01T09:00", insistUntilConfirmed: false },
    ]),
    null,
    personId,
    JSON.stringify({ frequency: "MONTHLY", interval: 1 }),
    false,
    null,
    "5511999990000",
    accountId,
    messageId,
    caseId,
  ]);
  await source.query(insert, [
    groupReminder,
    groupList,
    "Comprar leite",
    null,
    "2999-02-01",
    null,
    JSON.stringify([{ kind: "AT", at: "2999-02-01T08:00", insistUntilConfirmed: false }]),
    null,
    personId,
    null,
    false,
    memberId,
    null,
    null,
    null,
    null,
  ]);
  await source.query(insert, [
    talkReminder,
    personalList,
    "Falar com o Carlos",
    null,
    null,
    null,
    JSON.stringify([{
      kind: "WHEN_TALKING",
      targetProviderId: providerId,
      targetName: "Carlos",
      insistUntilConfirmed: false,
    }, {
      kind: "WHEN_TALKING",
      targetPersonId: memberId,
      targetName: "Ana",
      insistUntilConfirmed: false,
    }]),
    null,
    personId,
    null,
    false,
    null,
    null,
    null,
    null,
    null,
  ]);
  await source.query(insert, [
    doneReminder,
    personalList,
    "Já feito",
    null,
    null,
    null,
    JSON.stringify([{ kind: "AT", at: "2999-03-01T08:00", insistUntilConfirmed: false }]),
    "2026-11-05T10:00:00Z",
    personId,
    null,
    false,
    null,
    null,
    null,
    null,
    null,
  ]);
  await source.query(
    `INSERT INTO public.reminder_talk_alert (reminder_id, alert_index, recipient_person_id, target_provider_id,
      target_person_id, fired_at) VALUES ($1, 0, $2, $3, NULL, '2026-11-10T10:00:00Z'), ($1, 1, $2, NULL, $4, NULL)`,
    [talkReminder, personId, providerId, memberId],
  );
  await source.query("INSERT INTO public.follow_up (id, source, source_id) VALUES ($1, 'REMINDER', $2)", [
    randomUUID(),
    parentReminder,
  ]);
}, 300000);

afterAll(async () =>
{
  await Promise.all([source.end(), target.end(), targetOwner.end()]);
  await sourceDatabase.stop();
  await environment.stop();
}, 300000);

/** The rows the target holds for the scope, read as its owner with the scope named. */
async function targetCount(table: string, application = scope.applicationId): Promise<number>
{
  // The owner role passes the tenant policies, so the application and the tenant are named in the query itself.
  const rows = await targetOwner.query<CountRow>(
    `SELECT count(*) FROM ${table} WHERE application_id = $1 AND tenant_id = $2`,
    [application, scope.tenantId],
  );
  return Number(rows.rows[0]?.count);
}

async function targetRows<Row extends pg.QueryResultRow>(sql: string): Promise<readonly Row[]>
{
  const client = await target.connect();
  try
  {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.application_id', $1, true), set_config('app.tenant_id', $2, true)",
      [
        scope.applicationId,
        scope.tenantId,
      ],
    );
    const rows = await client.query<Row>(sql);
    await client.query("COMMIT");
    return rows.rows;
  }
  finally
  {
    client.release();
  }
}

it("counts what it would copy and writes nothing in a dry run", async () =>
{
  const result = await copyReminders(source, target, scope, true);
  expect(result).toMatchObject({
    dryRun: true,
    lists: 3,
    listsWritten: 3,
    reminders: 5,
    remindersWritten: 5,
    invalidCount: 0,
  });
  expect(await targetCount("reminder_list")).toBe(0);
  expect(await targetCount("reminder")).toBe(0);
});

it("copies lists and reminders with their ids, owners, assignees, authors, recipient and case, subtasks after parents", async () =>
{
  const result = await copyReminders(source, target, scope, false);
  expect(result).toMatchObject({ dryRun: false, listsWritten: 3, remindersWritten: 5, invalidCount: 0 });
  expect(await targetCount("reminder_list")).toBe(3);
  const lists = await targetRows<ListRow>(
    "SELECT id, owner_id, owner_kind FROM reminder_list ORDER BY name",
  );
  expect(lists).toEqual([
    { id: personalList, owner_id: personId, owner_kind: "PERSON" },
    // A group is the Runtime's `application_group_id`: its chat's account and address, the UUID only without a chat.
    { id: groupList, owner_id: groupApplicationId, owner_kind: "GROUP" },
    { id: chatlessList, owner_id: chatlessGroupId, owner_kind: "GROUP" },
  ]);
  const reminders = await targetRows<ReminderRow>(
    `SELECT id, assignee_id, created_by_id, recipient, case_id, case_open, to_char(due_time, 'HH24:MI') AS due_time
    FROM reminder WHERE id IN ('${parentReminder}', '${groupReminder}') ORDER BY title`,
  );
  expect(reminders).toEqual([
    {
      id: groupReminder,
      assignee_id: memberId,
      created_by_id: personId,
      recipient: null,
      case_id: null,
      case_open: false,
      due_time: null,
    },
    {
      id: parentReminder,
      assignee_id: null,
      created_by_id: personId,
      recipient: { address: "5511999990000", accountId, sourceMessageId: messageId },
      case_id: caseId,
      case_open: true,
      due_time: "09:00",
    },
  ]);
  const subtask = await targetRows<ParentRow>(
    `SELECT parent_reminder_id FROM reminder WHERE id = '${childReminder}'`,
  );
  expect(subtask[0]?.parent_reminder_id).toBe(parentReminder);
});

it("computes the alerts still to come as the service does, for each recipient in their zone, and none for past or completed ones", async () =>
{
  const alerts = await targetRows<ReminderAlertRow>(
    "SELECT reminder_id, recipient_id, due_at FROM reminder_alert ORDER BY reminder_id, recipient_id, due_at",
  );
  const mine = alerts.filter((alert) => alert.reminder_id === parentReminder);
  // Two future alerts for the personal list's only recipient, in the default zone (UTC-3): the past one is not scheduled.
  expect(mine.map((alert) => [alert.recipient_id, alert.due_at.toISOString()])).toEqual([
    [personId, "2999-01-09T12:00:00.000Z"],
    [personId, "2999-01-10T11:00:00.000Z"],
  ]);
  // An assigned reminder alerts its assignee alone, in their own zone (Lisbon, UTC+0 in February).
  expect(
    alerts.filter((alert) => alert.reminder_id === groupReminder).map((alert) => [
      alert.recipient_id,
      alert.due_at.toISOString(),
    ]),
  ).toEqual([[memberId, "2999-02-01T08:00:00.000Z"]]);
  expect(alerts.some((alert) => alert.reminder_id === doneReminder)).toBe(false);
});

it("keeps a WHEN_TALKING alert that had fired as fired", async () =>
{
  const talk = await targetRows<TalkRow>(
    `SELECT alert_index, fired_at FROM reminder_talk_alert WHERE reminder_id = '${talkReminder}' ORDER BY alert_index`,
  );
  expect(talk.map((row) => [row.alert_index, row.fired_at?.toISOString() ?? null])).toEqual([
    [0, "2026-11-10T10:00:00.000Z"],
    [1, null],
  ]);
});

it("writes nothing the second time, and copies no follow-up, notice or offer", async () =>
{
  const before = [
    await targetCount("reminder"),
    await targetCount("reminder_alert"),
    await targetCount("reminder_notice"),
  ];
  const again = await copyReminders(source, target, scope, false);
  expect(again).toMatchObject({
    listsWritten: 0,
    remindersWritten: 0,
    alertsScheduled: 0,
    talkAlertsFired: 0,
  });
  expect([
    await targetCount("reminder"),
    await targetCount("reminder_alert"),
    await targetCount("reminder_notice"),
  ])
    .toEqual(before);
  expect(before[2]).toBe(0);
});

it("copies into the application and tenant it is given and into no other", async () =>
{
  expect(await targetCount("reminder", randomUUID())).toBe(0);
});

it("refuses to write while a reminder cannot be copied, and names it", async () =>
{
  const badId = randomUUID();
  await source.query(
    `INSERT INTO public.reminder (id, list_id, title, alerts, created_at) VALUES ($1, $2, 'Quebrado',
      '[{"kind":"WHEN_TALKING"}]'::jsonb, now())`,
    [badId, personalList],
  );
  const other: ReminderScope = { applicationId: scope.applicationId, tenantId: randomUUID() };
  const dry = await copyReminders(source, target, other, true);
  expect(dry).toMatchObject({ invalidCount: 1, invalidReminders: [badId] });
  await expect(copyReminders(source, target, other, false)).rejects.toThrow(/cannot be copied/u);
  expect(await targetCount("reminder_list")).toBe(3);
  await source.query("DELETE FROM public.reminder WHERE id = $1", [badId]);
});

it("refuses a target whose search_path does not name the service schema", async () =>
{
  const connection = new URL(environment.connectionUrl("reminders_owner"));
  connection.searchParams.set("options", "-c role=reminders_owner");
  const bare = new pg.Pool({ connectionString: connection.href });
  try
  {
    await expect(copyReminders(source, bare, scope, false)).rejects.toThrow(/search_path/u);
  }
  finally
  {
    await bare.end();
  }
});

it("refuses a target that is the source's own database", () =>
{
  expect(() =>
    assertCopyTargetDiffersFromSource("postgres://a:b@db.local/jarvix", "postgres://c:d@DB.local:5432/jarvix")
  )
    .toThrow(/same database/u);
  expect(() =>
    assertCopyTargetDiffersFromSource("postgres://a:b@db.local/jarvix", "postgres://c:d@db.local/reminders")
  )
    .not.toThrow();
});
