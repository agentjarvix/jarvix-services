import { CapabilitySettingsSchema } from "@agentjarvix/sdk/contract";
import { type Kysely, sql } from "kysely";
import { ReminderList } from "../../../domain/entities/reminder/reminder-list.ts";
import { Reminder } from "../../../domain/entities/reminder/reminder.ts";
import type {
  CompletedReminder,
  FiredTalkAlert,
  IReminderRepository,
  ReminderAlert,
  ReminderCallerFacts,
  ReminderEntry,
  ReminderFilter,
  ReminderNotice,
  ReminderOffer,
  ReminderOwner,
  ReminderRecipient,
  ReminderScope,
  ReminderTalkAlert,
  ReminderTalkTarget,
  ReminderTenantScope,
  ReminderWindow,
} from "../../../domain/repositories/reminder/i-reminder-repository.ts";
import { inScope } from "../agent-transaction.ts";
import type { DB } from "../generated/database.ts";

/** A Reminder with its list as one query returns them; dates and times are read as the local text they are. */
interface ReminderEntryRow
{
  readonly id: string;
  readonly listId: string;
  readonly section: string | null;
  readonly title: string;
  readonly notes: string | null;
  readonly links: readonly string[];
  readonly tags: readonly string[];
  readonly priority: string | null;
  readonly flagged: boolean;
  readonly parentReminderId: string | null;
  readonly dueDate: string | null;
  readonly dueTime: string | null;
  readonly alerts: unknown;
  readonly recurrence: unknown;
  readonly dailySummary: boolean;
  readonly alertsInPrivate: boolean | null;
  readonly assigneeId: string | null;
  readonly recipient: unknown;
  readonly caseId: string | null;
  readonly caseOpen: boolean;
  readonly completedAt: Date | string | null;
  readonly createdById: string | null;
  readonly createdAt: Date | string;
  readonly proposedAt: Date | string | null;
  readonly proposalAskedAt: Date | string | null;
  readonly listName: string;
  readonly listOwnerId: string;
  readonly listOwnerKind: string;
  readonly listCreatedAt: Date | string;
}

/** What erasing an agent returns: how many rows went. */
interface ErasedAgentRow
{
  readonly removed: number;
}

interface ReminderListRow
{
  readonly id: string;
  readonly name: string;
  readonly ownerId: string;
  readonly ownerKind: string;
  readonly createdAt: Date | string;
}

interface NextOccurrenceRow
{
  readonly nextId: string | null;
}

interface AlertRow
{
  readonly reminderId: string;
  readonly recipientId: string;
  readonly dueAt: Date | string;
  readonly insistUntilConfirmed: boolean;
  readonly idempotencyKey: string;
}

interface TalkAlertRow
{
  readonly reminderId: string;
  readonly alertIndex: number;
  readonly recipientId: string;
  readonly idempotencyKey: string;
}

interface ZoneRow
{
  readonly personId: string;
  readonly timeZone: string;
}

interface MemberRow
{
  readonly groupId: string;
  readonly personId: string;
}

interface ChangedRow
{
  readonly personId: string;
}

interface ReminderIdRow
{
  readonly id: string;
}

interface ListOwnerRow
{
  readonly ownerKind: string;
  readonly ownerId: string;
}

interface FiredTalkRow
{
  readonly reminderId: string;
  readonly alertIndex: number;
  readonly title: string;
  readonly targetName: string;
  readonly noticeId: string;
}

interface MovedRow
{
  readonly moved: number;
}

interface OfferedRow
{
  readonly offered: boolean;
}

interface RescheduledRow
{
  readonly rescheduled: number;
}

interface ScopeRow
{
  readonly platformId: string;
  readonly tenantId: string;
  readonly agentId: string;
}

interface NotifiedRow
{
  readonly notified: number;
}

/** What a notice that ended says of the daily summary it told of; every field is null for another notice. */
interface SummaryNoticeRow
{
  readonly reminderId: string | null;
  readonly recipientId: string;
  readonly idempotencyKey: string;
}

interface ErasedRow
{
  readonly lists: number;
}

function instant(value: Date | string): string
{
  return new Date(value).toISOString();
}

function listOf(row: ReminderListRow): ReminderList
{
  return new ReminderList({
    id: row.id,
    name: row.name,
    ownerId: row.ownerId,
    ownerKind: row.ownerKind,
    createdAt: instant(row.createdAt),
  });
}

function reminderEntry(row: ReminderEntryRow): ReminderEntry
{
  return {
    reminder: new Reminder({
      id: row.id,
      listId: row.listId,
      section: row.section,
      title: row.title,
      notes: row.notes,
      links: row.links,
      tags: row.tags,
      priority: row.priority,
      flagged: row.flagged,
      parentReminderId: row.parentReminderId,
      dueDate: row.dueDate,
      dueTime: row.dueTime,
      alerts: row.alerts,
      recurrence: row.recurrence,
      dailySummary: row.dailySummary,
      assigneeId: row.assigneeId,
      alertsInPrivate: row.alertsInPrivate === true,
      recipient: row.recipient,
      caseId: row.caseId,
      caseOpen: row.caseOpen,
      completedAt: row.completedAt === null ? null : instant(row.completedAt),
      createdById: row.createdById,
      createdAt: instant(row.createdAt),
      proposedAt: row.proposedAt === null ? null : instant(row.proposedAt),
      proposalAskedAt: row.proposalAskedAt === null ? null : instant(row.proposalAskedAt),
    }),
    list: listOf({
      id: row.listId,
      name: row.listName,
      ownerId: row.listOwnerId,
      ownerKind: row.listOwnerKind,
      createdAt: row.listCreatedAt,
    }),
  };
}

function ownerIds(owners: readonly ReminderOwner[]): string[]
{
  return owners.map((owner) => owner.id);
}

export class PostgreSqlReminders implements IReminderRepository
{
  constructor(private readonly database: Kysely<DB>)
  {}

  lists(scope: ReminderScope, owners: readonly ReminderOwner[]): Promise<readonly ReminderList[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const rows = await this.listRows(transaction).where(
        "list.ownerId",
        "in",
        ownerIds(owners).concat(nobody),
      )
        .orderBy("list.ownerKind", "desc").orderBy(sql`lower(list.name)`).orderBy("list.id").execute();
      return rows.map(listOf);
    });
  }

  listNamed(scope: ReminderScope, owner: ReminderOwner, name: string): Promise<ReminderList>
  {
    const trimmed = name.trim();
    if (trimmed.length === 0) throw new Error("A Reminder list needs a name");
    return inScope(this.database, scope, async (transaction) =>
    {
      await sql`INSERT INTO reminder_list (name, owner_id, owner_kind)
        VALUES (${trimmed}, ${owner.id}, ${owner.kind}) ON CONFLICT DO NOTHING`.execute(transaction);
      const row = await this.listRows(transaction).where("list.ownerId", "=", owner.id)
        .where(sql<boolean>`lower(list.name) = lower(${trimmed})`).executeTakeFirst();
      if (row === undefined) throw new Error("The Reminder list is not available");
      return listOf(row);
    });
  }

  save(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminder: Reminder,
    recipients: readonly ReminderRecipient[],
  ): Promise<Reminder>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const list = await this.listRows(transaction).where("list.id", "=", reminder.listId)
        .where("list.ownerId", "in", ownerIds(owners).concat(nobody)).executeTakeFirst();
      if (list === undefined) throw new Error("The Reminder list is not available to these owners");
      const previous = await this.readRow(transaction, reminder.id, owners);
      if (previous === undefined)
      {
        const existing = await transaction.selectFrom("reminder").select("id").where("id", "=", reminder.id)
          .executeTakeFirst();
        if (existing !== undefined) throw new Error("The Reminder is not available to these owners");
      }
      if (reminder.parentReminderId !== null)
      {
        const parent = await this.readRow(transaction, reminder.parentReminderId, owners);
        if (parent === undefined || parent.listId !== reminder.listId)
        {
          throw new Error("A subtask belongs to a Reminder on the same list");
        }
      }
      // Opaque JSON is bounded as the SDK contract bounds it: an object of at most 16 KiB and 20 levels.
      CapabilitySettingsSchema.nullable().parse(reminder.recipient);
      const state = reminder.toJSON();
      // Asking and accepting change a proposal on their own, so a save that read it before never undoes them.
      const {
        id: _id,
        createdAt: _createdAt,
        createdById: _author,
        proposedAt,
        proposalAskedAt,
        ...changes
      } = state;
      const columns = {
        ...changes,
        links: [...changes.links],
        tags: [...changes.tags],
        alerts: JSON.stringify(changes.alerts),
        recurrence: changes.recurrence === null ? null : JSON.stringify(changes.recurrence),
        // Null, never false, where they go to the owner of the list.
        alertsInPrivate: changes.alertsInPrivate ? true : null,
        recipient: changes.recipient === null ? null : JSON.stringify(changes.recipient),
      };
      await transaction.insertInto("reminder").values({
        ...columns,
        id: state.id,
        createdAt: state.createdAt,
        createdById: state.createdById,
        proposedAt,
        proposalAskedAt,
      }).onConflict((conflict) => conflict.column("id").doUpdateSet(columns)).execute();
      if (previous === undefined || reminder.alertsDifferFrom(reminderEntry(previous).reminder))
      {
        await sql`SELECT reminder_reschedule_alerts(${reminder.id}, ${JSON.stringify(recipients)}::jsonb)`
          .execute(transaction);
      }
      if (previous === undefined && proposedAt !== null)
      {
        await sql`SELECT reminder_tell_proposed(${reminder.id})`.execute(transaction);
      }
      const saved = await this.readRow(transaction, reminder.id, owners);
      if (saved === undefined) throw new Error("The saved Reminder is not available");
      return reminderEntry(saved).reminder;
    });
  }

  read(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderId: string,
  ): Promise<ReminderEntry | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await this.readRow(transaction, reminderId, owners);
      return row === undefined ? null : reminderEntry(row);
    });
  }

  complete(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderId: string,
    completerToday: string,
    recipients: readonly ReminderRecipient[],
  ): Promise<CompletedReminder>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      if (await this.readRow(transaction, reminderId, owners) === undefined)
      {
        throw new Error("The Reminder is not available to these owners");
      }
      const completion = await sql<NextOccurrenceRow>`SELECT
        reminder_complete_occurrence(${reminderId}, ${completerToday}::date,
          ${JSON.stringify(recipients)}::jsonb) AS "nextId"`
        .execute(transaction);
      const nextId = completion.rows[0]?.nextId ?? null;
      const row = await this.readRow(transaction, reminderId, owners);
      if (row === undefined) throw new Error("The completed Reminder is not available");
      const next = nextId === null ? undefined : await this.readRow(transaction, nextId, owners);
      if (next === undefined && nextId !== null) throw new Error("The next occurrence is not available");
      return {
        reminder: reminderEntry(row).reminder,
        next: next === undefined ? null : reminderEntry(next).reminder,
      };
    });
  }

  delete(scope: ReminderScope, owners: readonly ReminderOwner[], reminderId: string): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      if (await this.readRow(transaction, reminderId, owners) === undefined)
      {
        throw new Error("The Reminder is not available to these owners");
      }
      await transaction.deleteFrom("reminder").where("id", "=", reminderId).execute();
    });
  }

  find(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    filter: ReminderFilter,
    limit: number,
  ): Promise<readonly ReminderEntry[]>
  {
    if (!Number.isInteger(limit) || limit <= 0)
    {
      throw new Error("Reminder query limit must be a positive integer");
    }
    return inScope(this.database, scope, async (transaction) =>
    {
      const text = filter.text?.trim();
      const undated = filter.includeUndated === true ? sql`reminder.due_date IS NULL` : sql`false`;
      const rows = await this.entryRows(transaction)
        .where("list.ownerId", "in", ownerIds(owners).concat(nobody))
        .$if(filter.listId !== undefined, (query) => query.where("reminder.listId", "=", filter.listId ?? ""))
        .$if(filter.caseId !== undefined, (query) => query.where("reminder.caseId", "=", filter.caseId ?? ""))
        .where("reminder.proposedAt", filter.status === "PROPOSED" ? "is not" : "is", null)
        .$if(filter.status === "OPEN", (query) => query.where("reminder.completedAt", "is", null))
        .$if(filter.status === "COMPLETED", (query) => query.where("reminder.completedAt", "is not", null))
        .$if(
          filter.dueFrom !== undefined,
          (query) => query.where(sql<boolean>`(reminder.due_date >= ${filter.dueFrom}::date OR ${undated})`),
        )
        .$if(
          filter.dueTo !== undefined,
          (query) => query.where(sql<boolean>`(reminder.due_date <= ${filter.dueTo}::date OR ${undated})`),
        )
        .$if(
          text !== undefined && text.length > 0,
          (query) =>
            query.where(
              sql<boolean>`(reminder.title ILIKE ${`%${text ?? ""}%`} OR reminder.notes ILIKE ${`%${
                text ?? ""
              }%`})`,
            ),
        )
        .orderBy(sql`reminder.completed_at IS NOT NULL`).orderBy(sql`reminder.due_date NULLS LAST`)
        .orderBy(sql`reminder.due_time NULLS LAST`).orderBy("reminder.createdAt").orderBy("reminder.id")
        .limit(limit).execute();
      return rows.map(reminderEntry);
    });
  }

  askProposals(scope: ReminderScope, groupId: string, askedAt: string): Promise<readonly ReminderEntry[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const asked = await sql<ReminderIdRow>`SELECT id FROM
        reminder_ask_proposals(${groupId}, ${askedAt}::timestamptz) AS id`.execute(transaction);
      const rows = await this.entryRows(transaction)
        .where("reminder.id", "in", asked.rows.map((row) => row.id).concat(nobody))
        .orderBy("reminder.createdAt").orderBy("reminder.id").execute();
      return rows.map(reminderEntry);
    });
  }

  acceptProposals(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderIds: readonly string[],
    recipients: readonly ReminderRecipient[],
  ): Promise<readonly string[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<ReminderIdRow>`SELECT id FROM reminder_accept_proposals(
        ${[...reminderIds]}::uuid[], ${ownerIds(owners)}::text[], ${JSON.stringify(recipients)}::jsonb) AS id`
        .execute(transaction);
      return rows.map((row) => row.id);
    });
  }

  discardProposals(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderIds: readonly string[] | null,
  ): Promise<readonly string[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const which = reminderIds === null
        ? sql`reminder.proposal_asked_at IS NULL`
        : sql`reminder.id = ANY(${[...reminderIds]}::uuid[])`;
      const { rows } = await sql<ReminderIdRow>`DELETE FROM reminder USING reminder_list list
        WHERE list.id = reminder.list_id AND list.owner_id = ANY(${ownerIds(owners)}::text[])
          AND reminder.proposed_at IS NOT NULL AND ${which}
        RETURNING reminder.id`.execute(transaction);
      return rows.map((row) => row.id);
    });
  }

  alertsDue(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    window: ReminderWindow,
  ): Promise<readonly ReminderAlert[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<AlertRow>`SELECT alert.reminder_id AS "reminderId",
          alert.recipient_id AS "recipientId", alert.due_at AS "dueAt",
          alert.insist_until_confirmed AS "insistUntilConfirmed", alert.idempotency_key AS "idempotencyKey"
        FROM reminder_alert alert
        JOIN reminder ON reminder.id = alert.reminder_id
        JOIN reminder_list list ON list.id = reminder.list_id
        WHERE alert.notified_at IS NULL AND alert.due_at >= ${window.start}::timestamptz
          AND alert.due_at < ${window.end}::timestamptz
          AND list.owner_id = ANY(${ownerIds(owners).concat(nobody)}::text[])
        ORDER BY alert.due_at, alert.reminder_id, alert.idempotency_key`.execute(transaction);
      return rows.map((row) => ({ ...row, dueAt: instant(row.dueAt) }));
    });
  }

  offer(scope: ReminderScope, offer: ReminderOffer): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<OfferedRow>`SELECT reminder_offer(${offer.senderId}, ${offer.groupId},
        ${offer.sourceMessageId}, ${offer.title}, ${offer.status}, ${offer.listName}) AS offered`
        .execute(transaction);
      return rows[0]?.offered === true;
    });
  }

  noteCaller(scope: ReminderScope, facts: ReminderCallerFacts, defaultZone: string): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      if (facts.timeZone !== undefined)
      {
        const changed = await sql<ChangedRow>`INSERT INTO reminder_person_zone (person_id, time_zone)
          VALUES (${facts.personId}, ${facts.timeZone})
          ON CONFLICT (platform_id, tenant_id, agent_id, person_id) DO UPDATE
          SET time_zone = EXCLUDED.time_zone, updated_at = now()
          WHERE reminder_person_zone.time_zone IS DISTINCT FROM EXCLUDED.time_zone
          RETURNING person_id AS "personId"`.execute(transaction);
        if (changed.rows.length > 0)
        {
          // The unsent alerts of this person were worked out in the zone they had before.
          const groups = await sql<MemberRow>`SELECT group_id AS "groupId", person_id AS "personId"
            FROM reminder_group_member WHERE person_id = ${facts.personId}`.execute(transaction);
          const owners: ReminderOwner[] = [
            { id: facts.personId, kind: "PERSON" },
            ...groups.rows.map((row): ReminderOwner => ({ id: row.groupId, kind: "GROUP" })),
          ];
          const recipients = await this.recipientsIn(transaction, owners, facts.personId, defaultZone);
          await sql`SELECT reminder_reschedule_recipient(${facts.personId}, ${
            JSON.stringify(recipients)
          }::jsonb)`.execute(transaction);
          await sql`SELECT routine_follow_zone(${facts.personId}, ${facts.timeZone}, now())`.execute(
            transaction,
          );
        }
      }
      if (facts.groupId !== undefined && facts.groupMemberIds !== undefined)
      {
        const told = new Set(facts.groupMemberIds);
        const kept = await sql<ChangedRow>`SELECT person_id AS "personId" FROM reminder_group_member
          WHERE group_id = ${facts.groupId}`.execute(transaction);
        const keptIds = new Set(kept.rows.map((row) => row.personId));
        const removed = [...keptIds].filter((id) => !told.has(id));
        const added = [...told].filter((id) => !keptIds.has(id));
        if (removed.length > 0)
        {
          await sql`DELETE FROM reminder_group_member
            WHERE group_id = ${facts.groupId} AND person_id = ANY(${removed}::text[])`.execute(transaction);
          await sql`SELECT routine_members_left(${facts.groupId}, ${removed}::text[], now())`.execute(
            transaction,
          );
        }
        if (added.length > 0)
        {
          await sql`INSERT INTO reminder_group_member (group_id, person_id)
            SELECT ${facts.groupId}, member FROM unnest(${added}::text[]) AS member
            ON CONFLICT DO NOTHING`.execute(transaction);
        }
        if (removed.length > 0 || added.length > 0)
        {
          // A member who left must have no alert, and one who came back has theirs again. The group's own alert stays as it
          // is, whoever joins or leaves.
          const recipients = await this.recipientsIn(
            transaction,
            [{ id: facts.groupId, kind: "GROUP" }],
            facts.personId,
            defaultZone,
          );
          const open = await sql<ReminderIdRow>`SELECT reminder.id FROM reminder
            JOIN reminder_list list ON list.id = reminder.list_id
            WHERE list.owner_kind = 'GROUP' AND list.owner_id = ${facts.groupId}
              AND reminder.completed_at IS NULL AND jsonb_array_length(reminder.alerts) > 0
              AND (reminder.assignee_id IS NOT NULL OR reminder.recipient IS NOT NULL OR reminder.daily_summary
                OR reminder.alerts_in_private)`
            .execute(
              transaction,
            );
          for (const row of open.rows)
          {
            await sql`SELECT reminder_reschedule_alerts(${row.id}, ${JSON.stringify(recipients)}::jsonb)`
              .execute(transaction);
          }
        }
      }
    });
  }

  recipients(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    actorId: string,
    defaultZone: string,
  ): Promise<readonly ReminderRecipient[]>
  {
    return inScope(
      this.database,
      scope,
      (transaction) => this.recipientsIn(transaction, owners, actorId, defaultZone),
    );
  }

  /** As `recipients`, in the transaction of a scope. */
  private async recipientsIn(
    transaction: Kysely<DB>,
    owners: readonly ReminderOwner[],
    actorId: string,
    defaultZone: string,
  ): Promise<readonly ReminderRecipient[]>
  {
    const groupIds = owners.filter((owner) => owner.kind === "GROUP").map((owner) => owner.id);
    const members = groupIds.length === 0 ? [] : (await sql<MemberRow>`SELECT group_id AS "groupId",
      person_id AS "personId" FROM reminder_group_member
      WHERE group_id = ANY(${groupIds}::text[])`.execute(transaction)).rows;
    const personIds = [
      ...new Set([actorId, ...owners.map((owner) => owner.id), ...members.map((row) => row.personId)]),
    ];
    const zones = new Map((await sql<ZoneRow>`SELECT person_id AS "personId", time_zone AS "timeZone"
      FROM reminder_person_zone WHERE person_id = ANY(${personIds}::text[])`.execute(transaction)).rows
      .map((row) => [row.personId, row.timeZone]));
    const zoneOf = (personId: string): string => zones.get(personId) ?? defaultZone;
    return owners.flatMap((owner): readonly ReminderRecipient[] =>
    {
      if (owner.kind === "PERSON")
      {
        return [{ ownerId: owner.id, recipientId: owner.id, timeZone: zoneOf(owner.id) }];
      }
      const people = members.filter((row) => row.groupId === owner.id).map((row) => row.personId);
      return [
        { ownerId: owner.id, recipientId: owner.id, timeZone: defaultZone },
        ...(people.length === 0 ? [actorId] : people).map((personId) => ({
          ownerId: owner.id,
          recipientId: personId,
          timeZone: zoneOf(personId),
        })),
      ];
    });
  }

  canAssign(scope: ReminderScope, listId: string, assigneeId: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const list = (await sql<ListOwnerRow>`SELECT owner_kind AS "ownerKind", owner_id AS "ownerId"
        FROM reminder_list WHERE id = ${listId}`.execute(transaction)).rows[0];
      if (list === undefined || list.ownerKind !== "GROUP") return false;
      const members = (await sql<ChangedRow>`SELECT person_id AS "personId" FROM reminder_group_member
        WHERE group_id = ${list.ownerId}`.execute(transaction)).rows;
      return members.length === 0 || members.some((member) => member.personId === assigneeId);
    });
  }

  insistAgain(
    scope: ReminderScope,
    reminderId: string,
    recipientId: string,
    at: string,
    timeZone: string,
  ): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<MovedRow>`SELECT reminder_insist_again(${reminderId}, ${recipientId},
        ${at}::timestamp, ${timeZone}) AS moved`.execute(transaction);
      return (rows[0]?.moved ?? 0) > 0;
    });
  }

  notifyAssignee(scope: ReminderScope, reminderId: string): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<OfferedRow>`SELECT reminder_notify_assignee(${reminderId}) AS offered`
        .execute(transaction);
      return rows[0]?.offered === true;
    });
  }

  fireTalkAlerts(
    scope: ReminderScope,
    recipientId: string,
    target: ReminderTalkTarget,
    groupId: string | null,
  ): Promise<readonly FiredTalkAlert[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<
        FiredTalkRow
      >`SELECT reminder_id AS "reminderId", alert_index AS "alertIndex", title,
        target_name AS "targetName", notice_id AS "noticeId"
        FROM reminder_fire_talk_alerts(${recipientId}, ${target.personId}, ${target.providerId}, ${groupId})`
        .execute(transaction);
      return rows;
    });
  }

  rescheduleRecipient(
    scope: ReminderScope,
    recipientId: string,
    recipients: readonly ReminderRecipient[],
  ): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<RescheduledRow>`SELECT reminder_reschedule_recipient(${recipientId},
        ${JSON.stringify(recipients)}::jsonb) AS rescheduled`.execute(transaction);
      return rows[0]?.rescheduled ?? 0;
    });
  }

  async scopesDue(now: string): Promise<readonly ReminderScope[]>
  {
    const { rows } = await sql<ScopeRow>`SELECT platform_id AS "platformId", tenant_id AS "tenantId",
        agent_id AS "agentId"
      FROM reminder_scopes_due(${now}::timestamptz)`.execute(this.database);
    return rows;
  }

  sweep(scope: ReminderScope, now: string, limit: number): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      await sql`SELECT reminder_drop_proposals(${now}::timestamptz)`.execute(transaction);
      const { rows } = await sql<NotifiedRow>`SELECT reminder_notify_due_alerts(${now}::timestamptz, ${limit})
        + routine_start_due_runs(${now}::timestamptz, ${limit}) AS notified`.execute(transaction);
      return rows[0]?.notified ?? 0;
    });
  }

  noticesDue(
    scope: ReminderScope,
    now: string,
    limit: number,
    leaseSeconds: number,
  ): Promise<readonly ReminderNotice[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      // Taken and moved ahead in one statement: a second sweep skips what the first holds, and finds it again only when
      // the lease ends. The order is that of the time each was due.
      const { rows } = await sql<ReminderNotice>`WITH due AS (
          SELECT id, next_attempt_at AS was FROM reminder_notice
          WHERE delivered_at IS NULL AND next_attempt_at <= ${now}::timestamptz
          ORDER BY next_attempt_at, id LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        ), claimed AS (
          UPDATE reminder_notice
          SET next_attempt_at = ${now}::timestamptz + make_interval(secs => ${leaseSeconds})
          FROM due WHERE reminder_notice.id = due.id
          RETURNING reminder_notice.id, reminder_notice.body, reminder_notice.attempts, due.was
        )
        SELECT id, body, attempts FROM claimed ORDER BY was, id`.execute(transaction);
      return rows;
    });
  }

  noticeAttempted(
    scope: ReminderScope,
    noticeId: string,
    delivered: boolean,
    now: string,
    retryAt: string | null,
    defaultZone: string,
  ): Promise<void>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<SummaryNoticeRow>`UPDATE reminder_notice
        SET delivered_at = CASE WHEN ${delivered} THEN ${now}::timestamptz END,
          attempts = attempts + CASE WHEN ${delivered} THEN 0 ELSE 1 END,
          next_attempt_at = CASE WHEN ${delivered} THEN NULL ELSE ${retryAt}::timestamptz END
        WHERE id = ${noticeId} AND delivered_at IS NULL
        RETURNING CASE WHEN body::jsonb ->> 'event' = 'reminder.daily_summary_due'
          THEN body::jsonb -> 'payload' ->> 'reminderId' END AS "reminderId",
          body::jsonb -> 'payload' ->> 'recipientId' AS "recipientId",
          body::jsonb -> 'payload' ->> 'idempotencyKey' AS "idempotencyKey"`.execute(transaction);
      // A daily summary moves to its next day when its notice is delivered or dropped, as Jarvix moves it; any other
      // notice leaves its Reminder as it is.
      const ended = delivered || retryAt === null;
      const summary = rows[0];
      if (ended && summary?.reminderId != null)
      {
        await this.advanceSummaryOf(
          transaction,
          summary.reminderId,
          summary.recipientId,
          summary.idempotencyKey,
          now,
          defaultZone,
        );
      }
    });
  }

  /** Move the daily summary a notice told of to its next day, counted from today in its recipient's time zone. */
  private async advanceSummaryOf(
    transaction: Kysely<DB>,
    reminderId: string,
    recipientId: string,
    idempotencyKey: string,
    now: string,
    defaultZone: string,
  ): Promise<void>
  {
    const list = (await sql<ListOwnerRow>`SELECT list.owner_kind AS "ownerKind", list.owner_id AS "ownerId"
      FROM reminder JOIN reminder_list list ON list.id = reminder.list_id
      WHERE reminder.id = ${reminderId}`.execute(transaction)).rows[0];
    if (list === undefined) return;
    const owner: ReminderOwner = { id: list.ownerId, kind: list.ownerKind === "GROUP" ? "GROUP" : "PERSON" };
    const recipients = await this.recipientsIn(transaction, [owner], recipientId, defaultZone);
    const zone = recipients.find((recipient) => recipient.recipientId === recipientId)?.timeZone
      ?? defaultZone;
    await sql`SELECT reminder_advance_daily_summary(${reminderId}, ${idempotencyKey},
      ${JSON.stringify(recipients)}::jsonb, (${now}::timestamptz AT TIME ZONE ${zone})::date)`.execute(
      transaction,
    );
  }

  talkAlertsWaiting(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    target: ReminderTalkTarget,
  ): Promise<readonly ReminderTalkAlert[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<TalkAlertRow>`SELECT waiting.reminder_id AS "reminderId",
          waiting.alert_index AS "alertIndex", waiting.recipient_id AS "recipientId",
          waiting.idempotency_key AS "idempotencyKey"
        FROM reminder_talk_alerts_waiting(${target.personId}::text, ${target.providerId}::text) waiting
        JOIN reminder ON reminder.id = waiting.reminder_id
        JOIN reminder_list list ON list.id = reminder.list_id
        WHERE list.owner_id = ANY(${ownerIds(owners).concat(nobody)}::text[])`.execute(transaction);
      return rows;
    });
  }

  erasePerson(scope: ReminderScope, personId: string): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<ErasedRow>`SELECT reminder_erase_person(${personId}) AS lists`
        .execute(transaction);
      return rows[0]?.lists ?? 0;
    });
  }

  eraseGroup(scope: ReminderScope, groupId: string): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<ErasedRow>`SELECT reminder_erase_group(${groupId}) AS lists`
        .execute(transaction);
      return rows[0]?.lists ?? 0;
    });
  }

  eraseAgent(scope: ReminderScope): Promise<number>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await sql<ErasedAgentRow>`SELECT reminder_erase_agent() AS removed`.execute(
        transaction,
      );
      return rows[0]?.removed ?? 0;
    });
  }

  eraseTenant(scope: ReminderTenantScope): Promise<void>
  {
    // The function runs with the rights of the table owner, so it reaches every agent of the customer that the call's own
    // settings name, and nothing when either the platform or the customer is missing.
    return inScope(this.database, scope, async (transaction) =>
    {
      await sql`SELECT reminder_erase_tenant()`.execute(transaction);
    });
  }

  private listRows(database: Kysely<DB>)
  {
    return database.selectFrom("reminderList as list")
      .select(["list.id", "list.name", "list.ownerId", "list.ownerKind", "list.createdAt"]);
  }

  private entryRows(database: Kysely<DB>)
  {
    return database.selectFrom("reminder")
      .innerJoin("reminderList as list", "list.id", "reminder.listId")
      .select([
        "reminder.id",
        "reminder.listId",
        "reminder.section",
        "reminder.title",
        "reminder.notes",
        "reminder.links",
        "reminder.tags",
        "reminder.priority",
        "reminder.flagged",
        "reminder.parentReminderId",
        sql<string | null>`to_char(reminder.due_date, 'YYYY-MM-DD')`.as("dueDate"),
        sql<string | null>`to_char(reminder.due_time, 'HH24:MI')`.as("dueTime"),
        "reminder.alerts",
        "reminder.recurrence",
        "reminder.dailySummary",
        "reminder.assigneeId",
        "reminder.alertsInPrivate",
        "reminder.recipient",
        "reminder.caseId",
        "reminder.caseOpen",
        "reminder.completedAt",
        "reminder.createdById",
        "reminder.createdAt",
        "reminder.proposedAt",
        "reminder.proposalAskedAt",
        "list.name as listName",
        "list.ownerId as listOwnerId",
        "list.ownerKind as listOwnerKind",
        "list.createdAt as listCreatedAt",
      ]);
  }

  private readRow(
    database: Kysely<DB>,
    reminderId: string,
    owners: readonly ReminderOwner[],
  ): Promise<ReminderEntryRow | undefined>
  {
    return this.entryRows(database).where("reminder.id", "=", reminderId)
      .where("list.ownerId", "in", ownerIds(owners).concat(nobody)).executeTakeFirst();
  }
}

/** An id no owner has, so that an empty list of owners sees nothing instead of failing as an empty IN. */
const nobody = "00000000-0000-0000-0000-000000000000";
