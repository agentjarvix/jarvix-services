import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApplicationIdSchema } from "../../services/reminder/application-id.ts";
import { ReminderRecurrenceSchema } from "../../services/reminder/reminder-recurrence.ts";

const reminderPriorities = ["LOW", "MEDIUM", "HIGH"] as const;
const reminderAlertKinds = ["AT", "BEFORE_DUE", "WHEN_TALKING"] as const;

/**
 * When a Reminder alerts: at a local moment ("sexta às 9h"), a number of minutes before its due date and time ("1 dia
 * antes"), each reaching its person at that moment in their own timezone; or when the person who set it next talks with
 * someone ("quando eu falar com o Carlos"), a provider the application knows, or a person.
 */
const ReminderAlertSchema = z.strictObject({
  kind: z.enum(reminderAlertKinds),
  /** The local date and time of an AT alert, such as 2026-12-25T09:00. */
  at: z.iso.datetime({ local: true, precision: -1 }).optional(),
  /** How many minutes before the due date and time a BEFORE_DUE alert fires. */
  offsetMinutes: z.int().nonnegative().optional(),
  /** The person a WHEN_TALKING alert waits for. */
  targetPersonId: ApplicationIdSchema.optional(),
  /** The Provider a WHEN_TALKING alert waits for. */
  targetProviderId: ApplicationIdSchema.optional(),
  /** The name of whom a WHEN_TALKING alert waits for, as the person was shown it. */
  targetName: z.string().trim().min(1).optional(),
  /** Whether the alert repeats until the person confirms it. */
  insistUntilConfirmed: z.boolean(),
}).superRefine((alert, context) =>
{
  const talking = alert.kind === "WHEN_TALKING";
  if (
    talking !== (alert.targetName !== undefined)
    || (talking && (alert.targetPersonId === undefined) === (alert.targetProviderId === undefined))
    || (!talking && (alert.targetPersonId !== undefined || alert.targetProviderId !== undefined))
  )
  {
    context.addIssue({
      code: "custom",
      path: ["kind"],
      message:
        "Only a WHEN_TALKING alert has a target, one person or one Provider with its name, and it must.",
    });
  }
  if ((alert.kind === "AT") !== (alert.at !== undefined))
  {
    context.addIssue({
      code: "custom",
      path: ["at"],
      message: "Only an AT alert has a local moment, and it must.",
    });
  }
  if ((alert.kind === "BEFORE_DUE") !== (alert.offsetMinutes !== undefined))
  {
    context.addIssue({
      code: "custom",
      path: ["offsetMinutes"],
      message: "Only a BEFORE_DUE alert has an offset, and it must.",
    });
  }
});

type ReminderState = Readonly<z.infer<typeof Reminder.schema>>;
/** What a person says about a Reminder; the list, identity, completion and authorship come from code. */
type ReminderContent = Omit<
  ReminderState,
  "id" | "listId" | "completedAt" | "createdById" | "createdAt" | "proposedAt" | "proposalAskedAt"
>;

/**
 * Something to do, buy, pick up or remember, on one Reminder list. It may have a due date, with or without a time,
 * and alerts; a completed Reminder is kept, so Jarvix can still answer when it was done.
 */
export class Reminder implements ReminderState
{
  static readonly schema = z.strictObject({
    id: z.uuid(),
    listId: z.uuid(),
    section: z.string().trim().min(1).nullable(),
    title: z.string().trim().min(1),
    notes: z.string().trim().min(1).nullable(),
    links: z.array(z.string().trim().min(1)).readonly(),
    tags: z.array(z.string().trim().min(1)).readonly(),
    priority: z.enum(reminderPriorities).nullable(),
    flagged: z.boolean(),
    parentReminderId: z.uuid().nullable(),
    dueDate: z.iso.date().nullable(),
    dueTime: z.iso.time({ precision: -1 }).nullable(),
    alerts: z.array(ReminderAlertSchema).readonly(),
    recurrence: ReminderRecurrenceSchema.nullable(),
    /** Whether this recurring Reminder is the person's summary of each day's Reminders, sent at its alert. */
    dailySummary: z.boolean(),
    /** The member of the list's group this Reminder is assigned to, whom its alert in the group names; null when unassigned. */
    assigneeId: ApplicationIdSchema.nullable(),
    /**
     * Whether the alerts of a group's Reminder go in private, to its assignee or, with none, to its creator, and not in
     * the group; false on a person's list, where they always do.
     */
    alertsInPrivate: z.boolean(),
    /** Whom Jarvix writes to at the Reminder's time when it is not its own audience; opaque, the caller's JSON; the store bounds it as the SDK's contract bounds opaque JSON. */
    recipient: z.json().nullable(),
    /** The case this Reminder belongs to; opaque, the caller's id. */
    caseId: z.uuid().nullable(),
    /** Whether the work of caseId is still going on, as the application last told: kept next to the link, never erased with it. */
    caseOpen: z.boolean(),
    completedAt: z.iso.datetime({ offset: true }).nullable(),
    createdById: ApplicationIdSchema.nullable(),
    createdAt: z.iso.datetime({ offset: true }),
    /** When it was heard in a Group and proposed, until someone there says yes; null on an ordinary Reminder. */
    proposedAt: z.iso.datetime({ offset: true }).nullable(),
    /** When the Group was asked about the proposal; null until then, and on an ordinary Reminder. */
    proposalAskedAt: z.iso.datetime({ offset: true }).nullable(),
  }).superRefine((reminder, context) =>
  {
    if (reminder.dueTime !== null && reminder.dueDate === null)
    {
      context.addIssue({ code: "custom", path: ["dueTime"], message: "A due time needs a due date." });
    }
    if (
      reminder.alerts.some((alert) => alert.kind === "BEFORE_DUE")
      && reminder.dueDate === null
    )
    {
      context.addIssue({
        code: "custom",
        path: ["alerts"],
        message: "An alert before the due date needs a due date.",
      });
    }
    if (reminder.recurrence !== null && reminder.dueDate === null)
    {
      context.addIssue({
        code: "custom",
        path: ["recurrence"],
        message: "A recurring Reminder needs a due date.",
      });
    }
    if (reminder.dailySummary && reminder.recurrence === null)
    {
      context.addIssue({ code: "custom", path: ["dailySummary"], message: "A daily summary repeats." });
    }
    if (reminder.parentReminderId === reminder.id)
    {
      context.addIssue({
        code: "custom",
        path: ["parentReminderId"],
        message: "A Reminder is not its own subtask.",
      });
    }
  });

  declare readonly id: ReminderState["id"];
  declare readonly listId: ReminderState["listId"];
  declare readonly section: ReminderState["section"];
  declare readonly title: ReminderState["title"];
  declare readonly notes: ReminderState["notes"];
  declare readonly links: ReminderState["links"];
  declare readonly tags: ReminderState["tags"];
  declare readonly priority: ReminderState["priority"];
  declare readonly flagged: ReminderState["flagged"];
  declare readonly parentReminderId: ReminderState["parentReminderId"];
  declare readonly dueDate: ReminderState["dueDate"];
  declare readonly dueTime: ReminderState["dueTime"];
  declare readonly alerts: ReminderState["alerts"];
  declare readonly recurrence: ReminderState["recurrence"];
  declare readonly dailySummary: ReminderState["dailySummary"];
  declare readonly assigneeId: ReminderState["assigneeId"];
  declare readonly alertsInPrivate: ReminderState["alertsInPrivate"];
  declare readonly recipient: ReminderState["recipient"];
  declare readonly caseId: ReminderState["caseId"];
  declare readonly caseOpen: ReminderState["caseOpen"];
  declare readonly completedAt: ReminderState["completedAt"];
  declare readonly createdById: ReminderState["createdById"];
  declare readonly createdAt: ReminderState["createdAt"];
  declare readonly proposedAt: ReminderState["proposedAt"];
  declare readonly proposalAskedAt: ReminderState["proposalAskedAt"];

  constructor(state: unknown)
  {
    Object.assign(this, Reminder.schema.parse(state));
    Object.freeze(this);
  }

  /** A new open Reminder on a list, written by a person. */
  static create(
    listId: string,
    content: ReminderContent,
    createdById: string,
    createdAt: string,
  ): Reminder
  {
    return new Reminder({
      ...content,
      id: randomUUID(),
      listId,
      completedAt: null,
      createdById,
      createdAt,
      proposedAt: null,
      proposalAskedAt: null,
    });
  }

  /** A new proposal on a Group's list: a task a person was heard agreeing on, which waits for a yes. */
  static propose(
    listId: string,
    content: ReminderContent,
    createdById: string,
    createdAt: string,
  ): Reminder
  {
    const reminder = Reminder.create(listId, content, createdById, createdAt);
    return new Reminder({ ...reminder.toJSON(), proposedAt: createdAt });
  }

  /** The same Reminder with what the person changed, possibly on another list. */
  edit(listId: string, content: ReminderContent): Reminder
  {
    return new Reminder({ ...this.toJSON(), ...content, listId });
  }

  /** The same Reminder linked to the work that was opened for it, which is going on. */
  withWork(caseId: string): Reminder
  {
    return new Reminder({ ...this.toJSON(), caseId, caseOpen: true });
  }

  /** The same Reminder with its work going on or not; the link stays. */
  withWorkOpen(caseOpen: boolean): Reminder
  {
    return new Reminder({ ...this.toJSON(), caseOpen });
  }

  /** Whether the alerts this Reminder should have scheduled, and whom they reach, differ from another version's. */
  alertsDifferFrom(other: Reminder): boolean
  {
    const moments = (reminder: Reminder): string =>
      JSON.stringify(reminder.alerts.map((alert) => [
        alert.kind,
        alert.at ?? null,
        alert.offsetMinutes ?? null,
        alert.targetPersonId ?? null,
        alert.targetProviderId ?? null,
        alert.insistUntilConfirmed,
      ]));
    return other.listId !== this.listId || other.dueDate !== this.dueDate || other.dueTime !== this.dueTime
      || other.completedAt !== this.completedAt || other.assigneeId !== this.assigneeId
      || other.alertsInPrivate !== this.alertsInPrivate
      || moments(other) !== moments(this);
  }

  toJSON(): ReminderState
  {
    return Reminder.schema.parse(this);
  }
}
