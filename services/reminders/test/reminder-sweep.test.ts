import { expect, it } from "vitest";
import {
  noticeLeaseSeconds,
  type ReminderNoticeSender,
} from "../src/application/notices/reminder-notice-delivery.ts";
import { sweepDueReminders } from "../src/application/notices/reminder-sweep.ts";
import { InMemoryReminders } from "./support/in-memory-reminders.ts";

const delivered: ReminderNoticeSender = () =>
  Promise.resolve({ delivery: { failure: null, status: 200 }, retryAt: null });
const now = new Date("2026-12-24T12:00:00Z");

it("notifies and sends for each agent that is due, and one agent's failure never stops the others", async () =>
{
  const reminders = new InMemoryReminders();
  reminders.dueScopes = [
    { platformId: "app-a", tenantId: "customer-1", agentId: "t-2" },
    { platformId: "app-a", tenantId: "customer-1", agentId: "t-1" },
  ];
  reminders.failingAgent = "t-2";
  reminders.dueNotices = [{ id: "event-1", body: "{}", attempts: 0 }];
  const failures: string[] = [];
  const result = await sweepDueReminders(
    reminders,
    () => delivered,
    now,
    100,
    "America/Sao_Paulo",
    (scope) => failures.push(scope.agentId),
    () => undefined,
  );
  expect(result).toEqual({ scopes: 2, notified: 2, sent: 1, failed: 1, withoutTarget: 0 });
  expect(failures).toEqual(["t-2"]);
  expect(reminders.attempted).toEqual(["t-1:event-1"]);
});

it("keeps the notices of a platform with no target undelivered, reports its ids, and still serves the others", async () =>
{
  const reminders = new InMemoryReminders();
  reminders.dueScopes = [
    { platformId: "app-without", tenantId: "customer-1", agentId: "t-1" },
    { platformId: "app-a", tenantId: "customer-1", agentId: "t-1" },
  ];
  reminders.dueNotices = [{ id: "event-1", body: "{}", attempts: 0 }];
  const reported: string[] = [];
  const result = await sweepDueReminders(
    reminders,
    (platformId) => platformId === "app-a" ? delivered : null,
    now,
    100,
    "America/Sao_Paulo",
    () => undefined,
    (scope) => reported.push(`${scope.platformId}/${scope.agentId}`),
  );
  expect(result).toMatchObject({ sent: 1, failed: 0, withoutTarget: 1 });
  expect(reported).toEqual(["app-without/t-1"]);
  // Nothing was attempted, so nothing was marked as tried: the notice is still due, with no attempt counted.
  expect(reminders.attempted).toEqual(["t-1:event-1"]);
});

it("holds the notices it claims for as long as sending all of them may take, each as slow as a send may be", () =>
{
  // A send gives up after 15 seconds; the whole batch is claimed at once, so the lease is for the whole batch.
  expect(noticeLeaseSeconds(100)).toBeGreaterThanOrEqual(100 * 15);
  expect(noticeLeaseSeconds(1)).toBeGreaterThan(15);
});
