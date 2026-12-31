import { z } from "zod";

const reminderFrequencies = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] as const;

/**
 * How a Reminder, or a routine, repeats: every interval days, weeks, months or years, a weekly one on given weekdays (1 Monday … 7
 * Sunday), until an optional last day. Completing an occurrence of a Reminder creates the next one.
 */
export const ReminderRecurrenceSchema = z.strictObject({
  frequency: z.enum(reminderFrequencies),
  interval: z.int().min(1).max(999_999_999),
  weekdays: z.array(z.int().min(1).max(7)).min(1).readonly().optional(),
  until: z.iso.date().optional(),
}).superRefine((recurrence, context) =>
{
  if (recurrence.weekdays !== undefined && recurrence.frequency !== "WEEKLY")
  {
    context.addIssue({
      code: "custom",
      path: ["weekdays"],
      message: "Only a weekly recurrence has weekdays.",
    });
  }
});
