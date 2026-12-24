import { expect, it } from "vitest";
import { sweepDueReminders } from "../src/application/notices/reminder-sweep.ts";
import { InMemoryReminders } from "./support/in-memory-reminders.ts";

it("notifies and sends for each tenant that is due, and one tenant's failure never stops the others", async () =>
{
  const reminders = new InMemoryReminders();
  reminders.dueScopes = [
    { applicationId: "app-a", tenantId: "t-2" },
    { applicationId: "app-a", tenantId: "t-1" },
  ];
  reminders.failingTenant = "t-2";
  reminders.dueNotices = [{ id: "event-1", body: "{}", attempts: 0 }];
  const failures: string[] = [];
  const result = await sweepDueReminders(
    reminders,
    () => Promise.resolve({ delivery: { failure: null, status: 200 }, retryAt: null }),
    new Date("2026-12-24T12:00:00Z"),
    100,
    (scope) => failures.push(scope.tenantId),
  );
  expect(result).toEqual({ scopes: 2, notified: 2, sent: 1, failed: 1 });
  expect(failures).toEqual(["t-2"]);
  expect(reminders.attempted).toEqual(["t-1:event-1"]);
});
