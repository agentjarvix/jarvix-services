import { CapabilitySettingsSchema } from "@agentjarvix/sdk/contract";
import { EventEnvelopeSchema } from "@agentjarvix/sdk/webhook";
import { z } from "zod";
import { ApplicationIdSchema } from "../../domain/services/reminder/application-id.ts";

/** A reminder's alert has come for one recipient; the key tells the application it is the same alert if it repeats. */
export const ReminderDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.due"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    recipientId: ApplicationIdSchema,
    title: z.string().min(1),
    dueAt: z.iso.datetime(),
    insistUntilConfirmed: z.boolean(),
    idempotencyKey: z.string().min(1),
    assigneeId: ApplicationIdSchema.nullable(),
    recipient: CapabilitySettingsSchema.nullable(),
    caseId: z.uuid().nullable(),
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

/** A daily summary, which is itself a recurring reminder, is due for one recipient. */
export const DailySummaryDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.daily_summary_due"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    recipientId: ApplicationIdSchema,
    dueAt: z.iso.datetime(),
    idempotencyKey: z.string().min(1),
  }),
});

/** A routine, such as a summary every Monday, whose time has come for one recipient. */
export const RoutineDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.routine_due"),
  payload: z.strictObject({
    routineId: z.uuid(),
    recipientId: ApplicationIdSchema,
    title: z.string().min(1),
    dueAt: z.iso.datetime(),
    idempotencyKey: z.string().min(1),
  }),
});

export const ReminderEventSchema = z.discriminatedUnion("event", [
  ReminderDueEventSchema,
  DailySummaryDueEventSchema,
  RoutineDueEventSchema,
  ReminderOfferedEventSchema,
  ReminderTalkAlertFiredEventSchema,
  ReminderAssignedEventSchema,
]);

export type ReminderEvent = z.infer<typeof ReminderEventSchema>;
