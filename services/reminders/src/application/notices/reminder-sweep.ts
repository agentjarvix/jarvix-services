import type {
  IReminderRepository,
  ReminderScope,
} from "../../domain/repositories/reminder/i-reminder-repository.ts";
import { type ReminderNoticeSender, sendDueNotices } from "./reminder-notice-delivery.ts";

/** What one pass of the sweep did, for its log. */
export interface ReminderSweepResult
{
  readonly scopes: number;
  readonly notified: number;
  readonly sent: number;
  readonly failed: number;
}

/**
 * One pass: for each application and tenant with something due at `now`, notify the alerts that are due, which keeps
 * their notices, and send the notices that are due. One tenant's failure is reported and never stops the others.
 */
export async function sweepDueReminders(
  reminders: IReminderRepository,
  send: ReminderNoticeSender,
  now: Date,
  limit: number,
  failed: (scope: ReminderScope, error: unknown) => void,
): Promise<ReminderSweepResult>
{
  const scopes = await reminders.scopesDue(now.toISOString());
  let notified = 0;
  let sent = 0;
  let failures = 0;
  for (const scope of scopes)
  {
    try
    {
      notified += await reminders.sweep(scope, now.toISOString(), limit);
      sent += await sendDueNotices(reminders, scope, send, now, limit);
    }
    catch (error)
    {
      failures += 1;
      failed(scope, error);
    }
  }
  return { scopes: scopes.length, notified, sent, failed: failures };
}
