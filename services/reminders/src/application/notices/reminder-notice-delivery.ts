import {
  nextWebhookAttempt,
  readWebhookSecrets,
  sendWebhook,
  type WebhookDelivery,
} from "@agentjarvix/sdk/webhook";
import type {
  IReminderRepository,
  ReminderNotice,
  ReminderScope,
} from "../../domain/repositories/reminder/i-reminder-repository.ts";
import { ReminderEventSchema } from "./reminder-events.ts";

/** Where an application receives its notices; the secret is read from where it is kept, never written here. */
export interface ReminderNoticeTarget
{
  readonly url: string;
  /** One secret, or two separated by a space, newest first, as `readWebhookSecrets` reads them. */
  readonly secrets: string;
  /** Exact URLs, the target's among them, that may be reached over http at a private address. */
  readonly internalUrls?: readonly string[];
}

/** What one attempt left behind: whether it was delivered and when to try again, if it is to be tried again. */
export interface ReminderNoticeAttempt
{
  readonly delivery: WebhookDelivery;
  readonly retryAt: Date | null;
}

/**
 * One attempt to tell the application. The id and the body are the kept notice's, the same in every attempt; the notice stays
 * until it is delivered and is sent again at `retryAt`, which is null once the attempts are over. Nothing is
 * said to a person: the application decides that.
 */
export async function deliverReminderEvent(
  target: ReminderNoticeTarget,
  notice: ReminderNotice,
  now: Date,
): Promise<ReminderNoticeAttempt>
{
  const parsed = ReminderEventSchema.parse(JSON.parse(notice.body));
  const delivery = await sendWebhook({
    url: target.url,
    id: parsed.id,
    body: notice.body,
    secrets: readWebhookSecrets(target.secrets),
    ...(target.internalUrls === undefined ? {} : { internalUrls: target.internalUrls }),
  });
  return {
    delivery,
    retryAt: delivery.failure === null ? null : nextWebhookAttempt(notice.attempts + 1, now),
  };
}

/** The longest one send takes: the webhook gives up after this, as the SDK sets it. */
const longestSendSeconds = 15;
/** Time on top of the sends for the marks and the database, so that a slow batch does not lose its lease. */
const leaseMarginSeconds = 60;

/** How long a sweep holds the notices it claimed: enough to send every one of them, each as slow as it may be. */
export function noticeLeaseSeconds(limit: number): number
{
  return limit * longestSendSeconds + leaseMarginSeconds;
}

/** One attempt at a kept notice; `deliverReminderEvent` to a target is the real one. */
export type ReminderNoticeSender = (notice: ReminderNotice, now: Date) => Promise<ReminderNoticeAttempt>;

/** How many notices a sweep claims at once: a sweep that dies holds only this many for the length of their lease. */
export const noticeClaimSize = 10;

/**
 * Sends the notices of a scope that are due and keeps what came of each, so a notice that failed is sent again at
 * its time even after a restart, and one that was delivered is never sent again. They are claimed a few at a time, each
 * claim with a lease for its own sends and counted from the moment it is made, so that a sweep that dies late holds
 * little and for a short time. How many it sent.
 */
export async function sendDueNotices(
  reminders: IReminderRepository,
  scope: ReminderScope,
  send: ReminderNoticeSender,
  now: Date,
  limit: number,
  defaultZone: string,
  claimSize: number = noticeClaimSize,
): Promise<number>
{
  const started = Date.now();
  let sent = 0;
  while (sent < limit)
  {
    const take = Math.min(claimSize, limit - sent);
    const claimedAt = new Date(now.getTime() + (Date.now() - started));
    const due = await reminders.noticesDue(scope, claimedAt.toISOString(), take, noticeLeaseSeconds(take));
    for (const notice of due)
    {
      const attempt = await send(notice, claimedAt);
      await reminders.noticeAttempted(
        scope,
        notice.id,
        attempt.delivery.failure === null,
        claimedAt.toISOString(),
        attempt.retryAt?.toISOString() ?? null,
        defaultZone,
      );
    }
    sent += due.length;
    if (due.length < take) break;
  }
  return sent;
}
