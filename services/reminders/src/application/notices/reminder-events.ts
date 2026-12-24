import { EventEnvelopeSchema } from "@jarvix/sdk/webhook";
import { z } from "zod";

/** A reminder's alert has come for one recipient; the key tells the application it is the same alert if it repeats. */
export const ReminderDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.due"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    recipientId: z.uuid(),
    title: z.string().min(1),
    dueAt: z.iso.datetime(),
    insistUntilConfirmed: z.boolean(),
    idempotencyKey: z.string().min(1),
  }),
});

/** A daily summary, which is itself a recurring reminder, is due for one recipient. */
export const DailySummaryDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.daily_summary_due"),
  payload: z.strictObject({
    reminderId: z.uuid(),
    recipientId: z.uuid(),
    dueAt: z.iso.datetime(),
    idempotencyKey: z.string().min(1),
  }),
});

/** A routine, such as a summary every Monday, whose time has come for one recipient. */
export const RoutineDueEventSchema = EventEnvelopeSchema.extend({
  event: z.literal("reminder.routine_due"),
  payload: z.strictObject({
    routineId: z.uuid(),
    recipientId: z.uuid(),
    title: z.string().min(1),
    dueAt: z.iso.datetime(),
    idempotencyKey: z.string().min(1),
  }),
});

export const ReminderEventSchema = z.discriminatedUnion("event", [
  ReminderDueEventSchema,
  DailySummaryDueEventSchema,
  RoutineDueEventSchema,
]);

export type ReminderEvent = z.infer<typeof ReminderEventSchema>;
