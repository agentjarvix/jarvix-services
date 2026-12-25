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
  /** Scopes whose notices were kept undelivered because their application has no target. */
  readonly withoutTarget: number;
}

/**
 * One pass: for each application and tenant with something due at `now`, notify the alerts that are due, which keeps
 * their notices, and send the notices that are due to their application's target. An application with no target keeps
 * its notices undelivered, as they are, and is reported by its ids; it is neither dropped nor given attempts it could
 * not make. One tenant's failure is reported and never stops the others.
 */
export async function sweepDueReminders(
  reminders: IReminderRepository,
  senderFor: (applicationId: string) => ReminderNoticeSender | null,
  now: Date,
  limit: number,
  defaultZone: string,
  failed: (scope: ReminderScope, error: unknown) => void,
  withoutTarget: (scope: ReminderScope) => void,
): Promise<ReminderSweepResult>
{
  const scopes = await reminders.scopesDue(now.toISOString());
  let notified = 0;
  let sent = 0;
  let failures = 0;
  let untargeted = 0;
  for (const scope of scopes)
  {
    try
    {
      notified += await reminders.sweep(scope, now.toISOString(), limit);
      const send = senderFor(scope.applicationId);
      if (send === null)
      {
        untargeted += 1;
        withoutTarget(scope);
        continue;
      }
      sent += await sendDueNotices(reminders, scope, send, now, limit, defaultZone);
    }
    catch (error)
    {
      failures += 1;
      failed(scope, error);
    }
  }
  return { scopes: scopes.length, notified, sent, failed: failures, withoutTarget: untargeted };
}
