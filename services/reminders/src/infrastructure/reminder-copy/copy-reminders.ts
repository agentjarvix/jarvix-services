import type pg from "pg";
import { ReminderList } from "../../domain/entities/reminder/reminder-list.ts";
import { Reminder } from "../../domain/entities/reminder/reminder.ts";
import type { ReminderScope } from "../../domain/repositories/reminder/i-reminder-repository.ts";
import { ApplicationIdSchema } from "../../domain/services/reminder/application-id.ts";

/** The time zone the previous Jarvix gave a person who had none. */
const defaultTimeZone = "America/Sao_Paulo";
const insertBatch = 500;
/** At most this many ids of rows that cannot be copied are named in the result. */
const namedInvalid = 20;

interface SchemaRow
{
  readonly schema: string | null;
}

interface SourceListRow
{
  readonly id: string;
  readonly owner_person_id: string | null;
  readonly owner_group_id: string | null;
  /** The Runtime's id of that group, the one every consumer knows it by. */
  readonly owner_group_application_id: string | null;
  readonly name: string;
  readonly sections: readonly string[];
  readonly created_at: Date;
}

interface SourceReminderRow
{
  readonly id: string;
  readonly list_id: string;
  readonly section: string | null;
  readonly title: string;
  readonly notes: string | null;
  readonly links: readonly string[];
  readonly tags: readonly string[];
  readonly priority: string | null;
  readonly flagged: boolean;
  readonly parent_reminder_id: string | null;
  readonly due_date: string | null;
  readonly due_time: string | null;
  readonly alerts: unknown;
  readonly recurrence: unknown;
  readonly daily_summary: boolean;
  readonly assignee_person_id: string | null;
  readonly recipient_address: string | null;
  readonly recipient_account_id: string | null;
  readonly recipient_source_message_id: string | null;
  readonly case_id: string | null;
  /** Whether the Jarvix case of case_id is still open. */
  readonly case_open: boolean;
  readonly completed_at: Date | null;
  readonly created_by_person_id: string | null;
  readonly created_at: Date;
}

interface SourceRecipientRow
{
  readonly list_id: string;
  readonly person_id: string;
  readonly time_zone: string;
}

interface SourceZoneRow
{
  readonly id: string;
  readonly time_zone: string;
}

interface SourceTalkRow
{
  readonly reminder_id: string;
  readonly alert_index: number;
  readonly recipient_person_id: string;
  readonly fired_at: Date;
}

interface IdRow
{
  readonly id: string;
}

interface CountRow
{
  readonly count: string;
}

/** Whom an alert of a list reaches, in the shape `reminder_reschedule_alerts` takes. */
interface CopiedRecipient
{
  readonly ownerId: string;
  readonly recipientId: string;
  readonly timeZone: string;
}

/** What a copy did, or with `dryRun` what it would do; nothing is written by a dry run. */
export interface ReminderCopyResult
{
  readonly dryRun: boolean;
  /** Lists in the source, and how many of them the target lacks. */
  readonly lists: number;
  readonly listsWritten: number;
  readonly reminders: number;
  readonly remindersWritten: number;
  /** Alerts the service computed for the Reminders it wrote, only those still to come. */
  readonly alertsScheduled: number;
  /** WHEN_TALKING alerts that had already fired in the source, kept as fired. */
  readonly talkAlertsFired: number;
  /** Ids of the Reminders that cannot be copied, at most twenty; the copy refuses to write while there are any. */
  readonly invalidReminders: readonly string[];
  readonly invalidCount: number;
}

interface CopyPlan
{
  readonly lists: readonly ReminderList[];
  /** The sections each source list holds: the service keeps the column but no longer reads it, so it goes beside. */
  readonly sections: ReadonlyMap<string, readonly string[]>;
  /** Parents before their subtasks. */
  readonly reminders: readonly Reminder[];
  readonly recipients: ReadonlyMap<string, readonly CopiedRecipient[]>;
  readonly fired: readonly SourceTalkRow[];
  readonly invalid: readonly string[];
}

function instant(value: Date): string
{
  return value.toISOString();
}

/** The caller's opaque recipient: the address, account and message the previous Jarvix wrote to, none when none. */
function recipientOf(row: SourceReminderRow): unknown
{
  if (row.recipient_address === null) return null;
  return {
    address: row.recipient_address,
    ...(row.recipient_account_id === null ? {} : { accountId: row.recipient_account_id }),
    ...(row.recipient_source_message_id === null ? {} : { sourceMessageId: row.recipient_source_message_id }),
  };
}

function listOf(row: SourceListRow): ReminderList
{
  const personal = row.owner_person_id !== null;
  return new ReminderList({
    id: row.id,
    name: row.name,
    ownerId: personal ? row.owner_person_id : row.owner_group_application_id,
    ownerKind: personal ? "PERSON" : "GROUP",
    createdAt: instant(row.created_at),
  });
}

function reminderOf(row: SourceReminderRow): Reminder
{
  return new Reminder({
    id: row.id,
    listId: row.list_id,
    section: row.section,
    title: row.title,
    notes: row.notes,
    links: row.links,
    tags: row.tags,
    priority: row.priority,
    flagged: row.flagged,
    parentReminderId: row.parent_reminder_id,
    dueDate: row.due_date,
    dueTime: row.due_time,
    alerts: row.alerts,
    recurrence: row.recurrence,
    dailySummary: row.daily_summary,
    assigneeId: row.assignee_person_id,
    recipient: recipientOf(row),
    caseId: row.case_id,
    caseOpen: row.case_open,
    completedAt: row.completed_at === null ? null : instant(row.completed_at),
    createdById: row.created_by_person_id,
    createdAt: instant(row.created_at),
  });
}

/** The Reminders with their parents first, so a subtask is written after the Reminder it belongs to. */
function parentsFirst(reminders: readonly Reminder[]): readonly Reminder[]
{
  const byId = new Map(reminders.map((reminder) => [reminder.id, reminder]));
  const depth = (reminder: Reminder): number =>
  {
    let levels = 0;
    for (let parent = reminder; parent.parentReminderId !== null && levels <= byId.size;)
    {
      const next = byId.get(parent.parentReminderId);
      if (next === undefined) break;
      parent = next;
      levels += 1;
    }
    return levels;
  };
  return reminders.map((reminder) => ({ reminder, level: depth(reminder) }))
    .sort((left, right) => left.level - right.level)
    .map((item) => item.reminder);
}

/** Reads what the source holds, in one read-only snapshot, and what of it can be copied. */
async function plan(source: pg.Pool): Promise<CopyPlan>
{
  const client = await source.connect();
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const lists = await client.query<SourceListRow>(
      `SELECT list.id, list.owner_person_id, list.owner_group_id,
        coalesce((SELECT chat.account_id || ':' || chat.chat_address FROM public.conversation chat
          WHERE chat.scope = 'GROUP' AND chat.owner_group_id = list.owner_group_id ORDER BY chat.id LIMIT 1),
          list.owner_group_id::text) AS owner_group_application_id,
        list.name, list.sections, list.created_at
      FROM public.reminder_list list ORDER BY list.id`,
    );
    const reminders = await client.query<SourceReminderRow>(
      `SELECT id, list_id, section, title, notes, links, tags, priority, flagged, parent_reminder_id,
        to_char(due_date, 'YYYY-MM-DD') AS due_date, to_char(due_time, 'HH24:MI') AS due_time,
        alerts, recurrence, daily_summary, assignee_person_id, recipient_address, recipient_account_id,
        recipient_source_message_id, case_id,
        EXISTS (SELECT 1 FROM public."case" item WHERE item.id = reminder.case_id AND item.status = 'OPEN') AS case_open,
        completed_at, created_by_person_id, created_at
      FROM public.reminder ORDER BY id`,
    );
    // Whom an alert of each open Reminder's list reaches, in the time zone of each, as the previous Jarvix chose them:
    // the Person of a personal list, every member of a group's; an assignee is added below.
    const members = await client.query<SourceRecipientRow>(
      `SELECT list.id AS list_id, person.id AS person_id,
        COALESCE(person.time_zone, $1) AS time_zone
      FROM public.reminder_list list JOIN public.person ON person.id = list.owner_person_id
      UNION
      SELECT list.id, person.id, COALESCE(person.time_zone, $1)
      FROM public.reminder_list list
      JOIN public.group_member member ON member.group_id = list.owner_group_id
      JOIN public.person ON person.id = member.person_id`,
      [defaultTimeZone],
    );
    const zones = await client.query<SourceZoneRow>(
      `SELECT id, COALESCE(time_zone, $1) AS time_zone FROM public.person`,
      [defaultTimeZone],
    );
    const fired = await client.query<SourceTalkRow>(
      `SELECT reminder_id, alert_index, recipient_person_id, fired_at
      FROM public.reminder_talk_alert WHERE fired_at IS NOT NULL`,
    );
    await client.query("COMMIT");
    const copiedLists = lists.rows.map(listOf);
    const sections = new Map(lists.rows.map((row) => [row.id, row.sections]));
    const ownerOf = new Map(copiedLists.map((list) => [list.id, list.ownerId]));
    const zoneOf = new Map(zones.rows.map((row) => [row.id, row.time_zone]));
    const recipients = new Map<string, CopiedRecipient[]>();
    for (const row of members.rows)
    {
      const owner = ownerOf.get(row.list_id);
      if (owner === undefined) continue;
      recipients.set(row.list_id, [
        ...(recipients.get(row.list_id) ?? []),
        { ownerId: owner, recipientId: row.person_id, timeZone: row.time_zone },
      ]);
    }
    const copied: Reminder[] = [];
    const invalid: string[] = [];
    for (const row of reminders.rows)
    {
      try
      {
        const reminder = reminderOf(row);
        copied.push(reminder);
        const owner = ownerOf.get(reminder.listId);
        const known = recipients.get(reminder.listId) ?? [];
        if (
          reminder.assigneeId !== null && owner !== undefined
          && !known.some((recipient) => recipient.recipientId === reminder.assigneeId)
        )
        {
          recipients.set(reminder.listId, [
            ...known,
            {
              ownerId: owner,
              recipientId: reminder.assigneeId,
              timeZone: zoneOf.get(reminder.assigneeId) ?? defaultTimeZone,
            },
          ]);
        }
      }
      catch
      {
        invalid.push(row.id);
      }
    }
    return {
      lists: copiedLists,
      sections,
      reminders: parentsFirst(copied),
      recipients,
      fired: fired.rows,
      invalid,
    };
  }
  catch (error)
  {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  finally
  {
    client.release();
  }
}

/** The ids, among these, that the target already holds. */
async function existing(
  transaction: pg.PoolClient,
  table: "reminder_list" | "reminder",
  ids: readonly string[],
): Promise<ReadonlySet<string>>
{
  const found = await transaction.query<IdRow>(`SELECT id FROM ${table} WHERE id = ANY($1::uuid[])`, [
    ids,
  ]);
  return new Set(found.rows.map((row) => row.id));
}

async function insertLists(
  transaction: pg.PoolClient,
  lists: readonly ReminderList[],
  sections: ReadonlyMap<string, readonly string[]>,
): Promise<number>
{
  const written = await transaction.query<IdRow>(
    `INSERT INTO reminder_list (id, owner_id, owner_kind, name, sections, created_at)
    SELECT item.id, item.owner_id, item.owner_kind, item.name, item.sections, item.created_at
    FROM jsonb_to_recordset($1::jsonb) AS item(id uuid, owner_id text, owner_kind text, name text, sections text[],
      created_at timestamptz)
    ON CONFLICT (id) DO NOTHING RETURNING id`,
    [JSON.stringify(
      lists.map((list) => list.toJSON()).map((list) => ({
        ...list,
        sections: sections.get(list.id) ?? [],
        owner_id: list.ownerId,
        owner_kind: list.ownerKind,
        created_at: list.createdAt,
      })),
    )],
  );
  return written.rows.length;
}

async function insertReminders(
  transaction: pg.PoolClient,
  reminders: readonly Reminder[],
): Promise<readonly string[]>
{
  const written = await transaction.query<IdRow>(
    `INSERT INTO reminder (id, list_id, section, title, notes, links, tags, priority, flagged,
      parent_reminder_id, due_date, due_time, alerts, recurrence, daily_summary, assignee_id, recipient, case_id,
      case_open, completed_at, created_by_id, created_at)
    SELECT item.id, item.list_id, item.section, item.title, item.notes, item.links, item.tags, item.priority,
      item.flagged, item.parent_reminder_id, item.due_date, item.due_time, item.alerts, item.recurrence,
      item.daily_summary, item.assignee_id, item.recipient, item.case_id, item.case_open, item.completed_at, item.created_by_id,
      item.created_at
    FROM jsonb_to_recordset($1::jsonb) AS item(id uuid, list_id uuid, section text, title text, notes text,
      links text[], tags text[], priority text, flagged boolean, parent_reminder_id uuid, due_date date,
      due_time time, alerts jsonb, recurrence jsonb, daily_summary boolean, assignee_id text, recipient jsonb,
      case_id uuid, case_open boolean, completed_at timestamptz, created_by_id text, created_at timestamptz)
    ON CONFLICT (id) DO NOTHING RETURNING id`,
    [JSON.stringify(
      reminders.map((reminder) => reminder.toJSON()).map((state) => ({
        id: state.id,
        list_id: state.listId,
        section: state.section,
        title: state.title,
        notes: state.notes,
        links: state.links,
        tags: state.tags,
        priority: state.priority,
        flagged: state.flagged,
        parent_reminder_id: state.parentReminderId,
        due_date: state.dueDate,
        due_time: state.dueTime,
        alerts: state.alerts,
        recurrence: state.recurrence,
        daily_summary: state.dailySummary,
        assignee_id: state.assigneeId,
        recipient: state.recipient,
        case_id: state.caseId,
        case_open: state.caseOpen,
        completed_at: state.completedAt,
        created_by_id: state.createdById,
        created_at: state.createdAt,
      })),
    )],
  );
  return written.rows.map((row) => row.id);
}

/**
 * Copies the Reminders and their lists of a Jarvix that is still running into this service, for one application and
 * one tenant given by the caller: the lists and Reminders with their ids; the owners, assignees and authors as the
 * text of their ids; the address, account and message a Reminder wrote to as its opaque recipient; the Case as it is.
 * The alerts still to come are computed again by the service, as on a write, and a WHEN_TALKING alert that had fired
 * stays fired. Follow-ups, notices and offers of the source are not copied. The source is only read.
 *
 * What the target already holds is never written again, so a second run writes nothing. A dry run reads both and
 * writes nothing. It refuses to write while any Reminder of the source cannot be copied as it is.
 */
export async function copyReminders(
  source: pg.Pool,
  target: pg.Pool,
  scope: ReminderScope,
  dryRun: boolean,
): Promise<ReminderCopyResult>
{
  const schema = (await target.query<SchemaRow>("SELECT current_schema() AS schema")).rows[0]?.schema;
  if (schema === undefined || schema === null || schema === "public")
  {
    throw new Error("The copy target must be the service login, whose search_path names the service schema");
  }
  ApplicationIdSchema.parse(scope.applicationId);
  ApplicationIdSchema.parse(scope.tenantId);
  const copy = await plan(source);
  const named = copy.invalid.slice(0, namedInvalid);
  const transaction = await target.connect();
  try
  {
    await transaction.query("BEGIN");
    await transaction.query(
      "SELECT set_config('app.application_id', $1, true), set_config('app.tenant_id', $2, true)",
      [scope.applicationId, scope.tenantId],
    );
    const listsHeld = await existing(transaction, "reminder_list", copy.lists.map((list) => list.id));
    const remindersHeld = await existing(
      transaction,
      "reminder",
      copy.reminders.map((reminder) => reminder.id),
    );
    const missingLists = copy.lists.filter((list) => !listsHeld.has(list.id));
    const missingReminders = copy.reminders.filter((reminder) => !remindersHeld.has(reminder.id));
    const base = {
      dryRun,
      lists: copy.lists.length,
      reminders: copy.reminders.length,
      invalidReminders: named,
      invalidCount: copy.invalid.length,
    };
    if (dryRun)
    {
      await transaction.query("ROLLBACK");
      return {
        ...base,
        listsWritten: missingLists.length,
        remindersWritten: missingReminders.length,
        alertsScheduled: 0,
        talkAlertsFired: 0,
      };
    }
    if (copy.invalid.length > 0)
    {
      throw new Error(
        `${String(copy.invalid.length)} Reminders of the source cannot be copied as they are (first ids: ${
          named.join(", ")
        }); nothing was written.`,
      );
    }
    const listsWritten = missingLists.length === 0
      ? 0
      : await insertLists(transaction, missingLists, copy.sections);
    const writtenIds = new Set<string>();
    for (let from = 0; from < missingReminders.length; from += insertBatch)
    {
      for (const id of await insertReminders(transaction, missingReminders.slice(from, from + insertBatch)))
      {
        writtenIds.add(id);
      }
    }
    const written = missingReminders.filter((reminder) => writtenIds.has(reminder.id));
    for (const reminder of written)
    {
      if (reminder.completedAt !== null) continue;
      await transaction.query("SELECT reminder_reschedule_alerts($1, $2::jsonb)", [
        reminder.id,
        JSON.stringify(copy.recipients.get(reminder.listId) ?? []),
      ]);
    }
    let talkAlertsFired = 0;
    for (const alert of copy.fired.filter((item) => writtenIds.has(item.reminder_id)))
    {
      const marked = await transaction.query(
        `UPDATE reminder_talk_alert SET fired_at = $4
        WHERE reminder_id = $1 AND alert_index = $2 AND recipient_id = $3 AND fired_at IS NULL`,
        [alert.reminder_id, alert.alert_index, alert.recipient_person_id, alert.fired_at],
      );
      talkAlertsFired += marked.rowCount ?? 0;
    }
    const scheduled = await transaction.query<CountRow>(
      "SELECT count(*) FROM reminder_alert WHERE reminder_id = ANY($1::uuid[])",
      [[...writtenIds]],
    );
    await transaction.query("COMMIT");
    return {
      ...base,
      listsWritten,
      remindersWritten: writtenIds.size,
      alertsScheduled: Number(scheduled.rows[0]?.count ?? 0),
      talkAlertsFired,
    };
  }
  catch (error)
  {
    await transaction.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  finally
  {
    transaction.release();
  }
}
