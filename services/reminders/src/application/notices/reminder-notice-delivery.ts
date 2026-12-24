import {
  nextWebhookAttempt,
  readWebhookSecrets,
  sendWebhook,
  type WebhookDelivery,
} from "@jarvix/sdk/webhook";
import { type ReminderEvent, ReminderEventSchema } from "./reminder-events.ts";

/** Where an application receives its notices; the secret is read from where it is kept, never written here. */
export interface ReminderNoticeTarget
{
  readonly url: string;
  /** One secret, or two separated by a space, newest first, as `readWebhookSecrets` reads them. */
  readonly secrets: string;
}

/** What one attempt left behind: whether it was delivered and when to try again, if it is to be tried again. */
export interface ReminderNoticeAttempt
{
  readonly delivery: WebhookDelivery;
  readonly retryAt: Date | null;
}

/**
 * One attempt to tell the application. The id and the body are the same in every attempt of one event; the caller keeps
 * the event until it is delivered and asks again at `retryAt`, which is null once the attempts are over. Nothing is
 * said to a person: the application decides that.
 */
export async function deliverReminderEvent(
  target: ReminderNoticeTarget,
  event: ReminderEvent,
  failedAttempts: number,
  now: Date,
): Promise<ReminderNoticeAttempt>
{
  const parsed = ReminderEventSchema.parse(event);
  const delivery = await sendWebhook({
    url: target.url,
    id: parsed.id,
    body: JSON.stringify(parsed),
    secrets: readWebhookSecrets(target.secrets),
  });
  return {
    delivery,
    retryAt: delivery.failure === null ? null : nextWebhookAttempt(failedAttempts + 1, now),
  };
}
