import { CapabilitySettingsSchema } from "@agentjarvix/sdk/contract";
import { EventEnvelopeSchema } from "@agentjarvix/sdk/webhook";
import { z } from "zod";
import { ApplicationIdSchema } from "../../domain/services/reminder/application-id.ts";

/** What an alert tells of its Reminder. */
const ReminderDuePayloadSchema = z.strictObject({
  reminderId: z.uuid(),
  /** Null for a Group's alert, which then names its Group in `groupId`. */
  recipientId: ApplicationIdSchema.nullable(),
  title: z.string().min(1),
  dueAt: z.iso.datetime(),
  insistUntilConfirmed: z.boolean(),
  idempotencyKey: z.string().min(1),
  assigneeId: ApplicationIdSchema.nullable(),
  recipient: CapabilitySettingsSchema.nullable(),
  caseId: z.uuid().nullable(),
  // A notice kept before the notes were told has none.
  notes: z.string().nullable().default(null),
  // A notice kept before these were told has none of them.
  listName: z.string().min(1).optional(),
  dueDate: z.iso.date().nullable().optional(),
  dueTime: z.iso.time({ precision: -1 }).nullable().optional(),
  /** The Group that owns the Reminder's list; null for a personal list. */
  groupId: ApplicationIdSchema.nullable().optional(),
  /** Who created the Reminder, told only for a Group's alert with no assignee, so the application tells them. */
  createdById: ApplicationIdSchema.nullable().optional(),
}).refine(
  ({ recipientId, groupId }) => recipientId !== null || (groupId !== undefined && groupId !== null),
  { error: "A Group's alert names its Group", path: ["groupId"] },
);

/**
 * A reminder's alert has come for one recipient, or for a Group when `recipientId` is null: a Reminder of a Group has one
 * alert, which the application tells in the Group, naming its assignee when it has one. The key tells the application
 * it is the same alert if it repeats.
 */
export const ReminderDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.due"),
  payload: ReminderDuePayloadSchema,
});

/**
 * The alerts of one person, or of one Group when `recipientId` is null, due in the same minute: the application tells them in
 * one message. Each Reminder is told as it would be alone, with a key of its own. A daily summary, or a Reminder written
 * to someone outside, never comes here.
 */
export const RemindersDueTogetherEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.due_together"),
  payload: z.strictObject({
    recipientId: ApplicationIdSchema.nullable(),
    /** The Group whose alerts these are; null for a person's, whose Reminders may each name a Group. */
    groupId: ApplicationIdSchema.nullable(),
    idempotencyKey: z.string().min(1),
    /** Two or more, unless a Group erased since then took its own out. */
    reminders: z.array(ReminderDuePayloadSchema).min(1),
  }).refine(({ recipientId, groupId }) => (recipientId === null) !== (groupId === null), {
    error: "The alerts are of one person or of one Group",
    path: ["groupId"],
  }),
});

/** The sender of an input of a group is offered a pending item, which the application asks them to keep. */
export const ReminderOfferedEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.offered"),
  payload: z.strictObject({
    senderId: ApplicationIdSchema,
    groupId: ApplicationIdSchema,
    sourceMessageId: ApplicationIdSchema,
    title: z.string().min(1),
    status: z.string().min(1).nullable(),
    listName: z.string().min(1),
  }),
});

/** A Reminder was assigned to someone other than who assigned it, so the application tells them. */
export const ReminderAssignedEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.assigned"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    assigneeId: ApplicationIdSchema,
    assignedById: ApplicationIdSchema,
    title: z.string().min(1),
    listName: z.string().min(1),
    dueDate: z.iso.date().nullable(),
    idempotencyKey: z.string().min(1),
    // A notice kept before these were told has none of them.
    /** The Group that owns the Reminder's list. */
    groupId: ApplicationIdSchema.nullable().optional(),
    /** Whether the Reminder's alerts go in private to the assignee, and not in the Group. */
    alertsInPrivate: z.boolean().optional(),
  }),
});

/**
 * A task was heard in a Group and proposed, so the application asks the Group about it once the conversation settles: it
 * takes what there is to ask then with `ask_proposals`.
 */
export const ReminderProposedEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.proposed"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    groupId: ApplicationIdSchema,
    idempotencyKey: z.string().min(1),
  }),
});

/** A "when talking" alert fired: its person talked with whom it waited for, so the application reminds them. */
export const ReminderTalkAlertFiredEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.talk_alert_fired"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    alertIndex: z.int().nonnegative(),
    recipientId: ApplicationIdSchema,
    title: z.string().min(1),
    targetName: z.string(),
    idempotencyKey: z.string().min(1),
  }),
});

/** One open Reminder in a daily summary. */
export const DailySummaryItemSchema = z.strictObject({
  title: z.string().min(1),
  listName: z.string().min(1),
  groupId: ApplicationIdSchema.nullable(),
  dueDate: z.iso.date().nullable(),
  dueTime: z.iso.time({ precision: -1 }).nullable(),
  caseOpen: z.boolean(),
});

/** A daily summary, which is itself a recurring reminder, is due for one recipient. */
export const DailySummaryDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.daily_summary_due"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    recipientId: ApplicationIdSchema,
    dueAt: z.iso.datetime(),
    idempotencyKey: z.string().min(1),
    // The person's open Reminders due up to that day or with no date, most urgent first, at most 50; [] when nothing is
    // due. A notice kept before this was told has none.
    reminders: z.array(DailySummaryItemSchema).max(50).optional(),
    // How many more there are beyond those 50, or 0.
    more: z.int().nonnegative().optional(),
  }),
});

/**
 * A run of a routine is due: the application does the work on behalf of `createdById`, sends its result to the Group, or
 * to `recipientId` alone when there is one, and tells what came of it with `record_routine_run`. After `deadline` it is too
 * late to.
 */
export const RoutineDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("routine.due"),
  payload: z.strictObject({
    routineId: z.uuid(),
    runId: z.uuid(),
    name: z.string().min(1),
    instructions: z.string().min(1),
    createdById: ApplicationIdSchema,
    /** Who the result goes to in private; null when it goes to the Group. */
    recipientId: ApplicationIdSchema.nullable(),
    /** The Group that owns the routine; null for a person's. */
    groupId: ApplicationIdSchema.nullable(),
    dueAt: z.iso.datetime(),
    deadline: z.iso.datetime(),
    /** What the last run kept for this one to compare with; null when there is none. */
    lastResult: z.string().nullable(),
    lastRunAt: z.iso.datetime().nullable(),
    idempotencyKey: z.string().min(1),
  }),
});

/**
 * A routine changed out of sight of who follows it: a member changed the Group's from another conversation (`byId`), or the
 * service did by itself (`byId` null), when a run had no answer or the routine had to stop.
 */
export const RoutineChangedEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("routine.changed"),
  payload: z.strictObject({
    routineId: z.uuid(),
    name: z.string().min(1),
    action: z.enum(["CHANGED", "PAUSED", "RESUMED", "DELETED", "RUN_FAILED"]),
    byId: ApplicationIdSchema.nullable(),
    /** Why a paused one stopped; null for every other action. */
    pauseReason: z.enum(["ASKED", "FAILURES", "CREATOR_LEFT"]).nullable(),
    /** After a run that failed, whether a next one is coming; null for every other action. */
    runsAgain: z.boolean().nullable(),
    recipientId: ApplicationIdSchema.nullable(),
    groupId: ApplicationIdSchema.nullable(),
    idempotencyKey: z.string().min(1),
  }),
});

export const ReminderEventSchema = z.discriminatedUnion("event", [
  ReminderDueEventSchema,
  RemindersDueTogetherEventSchema,
  DailySummaryDueEventSchema,
  ReminderOfferedEventSchema,
  ReminderTalkAlertFiredEventSchema,
  ReminderAssignedEventSchema,
  ReminderProposedEventSchema,
  RoutineDueEventSchema,
  RoutineChangedEventSchema,
]);

export type ReminderEvent = z.infer<typeof ReminderEventSchema>;
