import { signWebhook, verifyWebhook } from "@agentjarvix/sdk/webhook";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { type ReminderEvent, ReminderEventSchema } from "../src/application/notices/reminder-events.ts";
import { deliverReminderEvent } from "../src/application/notices/reminder-notice-delivery.ts";
import type { ReminderNotice } from "../src/domain/repositories/reminder/i-reminder-repository.ts";

/** A secret made for this run, so none is written in the code. */
const secret = randomBytes(32).toString("base64");

const event: ReminderEvent = {
  id: "0199d2c0-7b1e-7c2a-8f3d-1a2b3c4d5e6f",
  event: "reminder.due",
  externalTenantId: randomUUID(),
  externalAgentId: randomUUID(),
  sequence: null,
  createdAt: "2026-12-24T12:00:00Z",
  payload: {
    reminderId: randomUUID(),
    recipientId: randomUUID(),
    title: "Levar o carro na oficina",
    dueAt: "2026-12-24T12:00:00Z",
    insistUntilConfirmed: false,
    idempotencyKey: "reminder-alert:x:0:y:2026-12-24T12:00:00Z",
    assigneeId: null,
    recipient: null,
    caseId: null,
    notes: null,
  },
};

function notice(attempts: number): ReminderNotice
{
  return { id: event.id, body: JSON.stringify(event), attempts };
}

it("signs an event the platform can verify and read back as the same event", () =>
{
  const body = JSON.stringify(event);
  const headers = signWebhook({ id: event.id, body, secrets: [secret], sentAt: new Date() });
  expect(ReminderEventSchema.parse(verifyWebhook({ headers, body, secret }))).toEqual(event);
});

it("refuses an event with a payload of another event", () =>
{
  expect(ReminderEventSchema.safeParse({ ...event, event: "reminder.offered" }).success).toBe(false);
});

it("never delivers to an address that is not public, and says when to try again", async () =>
{
  const now = new Date("2026-12-24T12:00:00Z");
  const first = await deliverReminderEvent(
    { url: "https://127.0.0.1/hook", secrets: secret },
    notice(0),
    now,
  );
  expect(first.delivery.failure).toBe("BLOCKED");
  expect(first.retryAt).not.toBeNull();
  const last = await deliverReminderEvent({ url: "https://127.0.0.1/hook", secrets: secret }, notice(8), now);
  expect(last.retryAt).toBeNull();
});

it("reads a notice kept before the notes were told as one with null notes", () =>
{
  const { notes: _notes, ...older } = event.payload;
  const parsed = ReminderEventSchema.parse({ ...event, payload: older });
  expect(parsed.event === "reminder.due" && parsed.payload.notes).toBeNull();
});

it("reads a notice kept before the list and the due moment were told as one without them", () =>
{
  const parsed = ReminderEventSchema.parse(event);
  expect(parsed.event === "reminder.due" && parsed.payload.listName).toBeUndefined();
  const told = ReminderEventSchema.parse({
    ...event,
    payload: { ...event.payload, listName: "Casa", dueDate: "2026-12-24", dueTime: "09:00", groupId: null },
  });
  expect(told.event === "reminder.due" && told.payload.groupId).toBeNull();
});

it("reads a Group's alert, which names its Group and no person, and refuses one that names neither", () =>
{
  const forGroup = { ...event.payload, recipientId: null, groupId: "group-1" };
  expect(ReminderEventSchema.safeParse({ ...event, payload: forGroup }).success).toBe(true);
  expect(ReminderEventSchema.safeParse({ ...event, payload: { ...forGroup, groupId: null } }).success).toBe(
    false,
  );
  expect(
    ReminderEventSchema.safeParse({ ...event, payload: { ...event.payload, recipientId: null } }).success,
  )
    .toBe(false);
});

it("reads a daily summary with its Reminders, or one kept before they were told, and refuses more than 50", () =>
{
  const summary = {
    id: event.id,
    event: "reminder.daily_summary_due",
    externalTenantId: event.externalTenantId,
    externalAgentId: event.externalAgentId,
    sequence: null,
    createdAt: event.createdAt,
    payload: {
      reminderId: randomUUID(),
      recipientId: randomUUID(),
      dueAt: "2026-12-24T12:00:00Z",
      idempotencyKey: "reminder-alert:x:0:y:2026-12-24T12:00:00Z",
    },
  };
  expect(ReminderEventSchema.safeParse(summary).success).toBe(true);
  const item = {
    title: "Pagar a luz",
    listName: "Casa",
    groupId: null,
    dueDate: null,
    dueTime: null,
    caseOpen: false,
  };
  const withItems = (count: number) => ({
    ...summary,
    payload: { ...summary.payload, reminders: Array.from({ length: count }, () => item) },
  });
  expect(ReminderEventSchema.safeParse(withItems(0)).success).toBe(true);
  expect(ReminderEventSchema.safeParse(withItems(50)).success).toBe(true);
  expect(ReminderEventSchema.safeParse(withItems(51)).success).toBe(false);
  const counted = (more: number) => ({ ...summary, payload: { ...summary.payload, reminders: [], more } });
  expect(ReminderEventSchema.safeParse(counted(0)).success).toBe(true);
  expect(ReminderEventSchema.safeParse(counted(7)).success).toBe(true);
  expect(ReminderEventSchema.safeParse(counted(-1)).success).toBe(false);
});

it("reads the alerts of one person, or of one Group, told together, and refuses those of both or of nobody", () =>
{
  const read = (
    recipientId: string | null,
    groupId: string | null,
    reminders: readonly unknown[] = [event.payload],
  ) =>
    ReminderEventSchema.safeParse({
      ...event,
      event: "reminder.due_together",
      payload: { recipientId, groupId, idempotencyKey: `reminder-together:${event.id}`, reminders },
    }).success;
  expect(read("ana", null)).toBe(true);
  expect(read(null, "casa")).toBe(true);
  expect(read("ana", "casa")).toBe(false);
  expect(read(null, null)).toBe(false);
  expect(read("ana", null, [])).toBe(false);
});
