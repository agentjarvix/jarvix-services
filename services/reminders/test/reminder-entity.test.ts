import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Reminder } from "../src/domain/entities/reminder/reminder.ts";

const listId = randomUUID();
const created = "2026-12-24T12:00:00.000Z";

function state(overrides: Record<string, unknown> = {}): Record<string, unknown>
{
  return {
    id: randomUUID(),
    listId,
    section: null,
    title: "Trocar o óleo",
    notes: null,
    links: [],
    tags: [],
    priority: null,
    flagged: false,
    parentReminderId: null,
    dueDate: null,
    dueTime: null,
    alerts: [],
    recurrence: null,
    dailySummary: false,
    assigneeId: null,
    recipient: null,
    caseId: null,
    alertsInPrivate: false,
    caseOpen: false,
    completedAt: null,
    createdById: "person-1",
    createdAt: created,
    proposedAt: null,
    proposalAskedAt: null,
    ...overrides,
  };
}

it("keeps every field a Reminder may have: notes, links, section, tags, priority, flag, subtask, assignee, due day and time, alerts, recurrence (REM-004)", () =>
{
  const full = state({
    section: "Feira",
    notes: "Marca X",
    links: ["https://example.test/a"],
    tags: ["carro"],
    priority: "HIGH",
    flagged: true,
    parentReminderId: randomUUID(),
    dueDate: "2999-01-10",
    dueTime: "09:00",
    alerts: [{ kind: "BEFORE_DUE", offsetMinutes: 60, insistUntilConfirmed: false }],
    recurrence: { frequency: "WEEKLY", interval: 2, weekdays: [1, 5], until: "2999-12-31" },
    assigneeId: "person-2",
  });
  expect(new Reminder(full).toJSON()).toEqual(full);
  for (const priority of ["LOW", "MEDIUM", "HIGH"])
  {
    expect(new Reminder(state({ priority })).priority).toBe(priority);
  }
});

it("refuses a due time without a due date, a priority that is not low, medium or high, and a Reminder that is its own subtask (REM-004)", () =>
{
  expect(() => new Reminder(state({ dueTime: "09:00" }))).toThrow();
  expect(() => new Reminder(state({ priority: "URGENT" }))).toThrow();
  const id = randomUUID();
  expect(() => new Reminder(state({ id, parentReminderId: id }))).toThrow();
});

it("accepts the alert kinds AT, BEFORE_DUE and WHEN_TALKING, and no other kind, such as one by place (REM-006, REM-046)", () =>
{
  const at = { kind: "AT", at: "2999-01-10T09:00", insistUntilConfirmed: false };
  const before = { kind: "BEFORE_DUE", offsetMinutes: 1440, insistUntilConfirmed: false };
  const talking = {
    kind: "WHEN_TALKING",
    targetProviderId: "provider-1",
    targetName: "Carlos",
    insistUntilConfirmed: false,
  };
  expect(new Reminder(state({ dueDate: "2999-01-10", alerts: [at, before, talking] })).alerts).toHaveLength(
    3,
  );
  expect(() =>
    new Reminder(state({ alerts: [{ kind: "AT_PLACE", place: "casa", insistUntilConfirmed: false }] }))
  )
    .toThrow();
  // An alert before the due date needs one; an AT alert needs its moment and no offset.
  expect(() => new Reminder(state({ alerts: [before] }))).toThrow();
  expect(() => new Reminder(state({ alerts: [{ kind: "AT", insistUntilConfirmed: false }] }))).toThrow();
});

it("needs one target and a name for a WHEN_TALKING alert, and gives them to no other kind (REM-012)", () =>
{
  const talking = { kind: "WHEN_TALKING", targetName: "Carlos", insistUntilConfirmed: false };
  expect(() => new Reminder(state({ alerts: [talking] }))).toThrow();
  expect(() => new Reminder(state({ alerts: [{ ...talking, targetPersonId: "a", targetProviderId: "b" }] })))
    .toThrow();
  expect(() => new Reminder(state({ alerts: [{ ...talking, targetPersonId: "a" }] }))).not.toThrow();
  expect(() => new Reminder(state({ alerts: [{ ...talking, targetPersonId: "a", targetName: undefined }] })))
    .toThrow();
});

it("repeats DAILY, WEEKLY on weekdays 1 to 7, MONTHLY or YEARLY, every N, only with a due date, and a daily summary must repeat (REM-017, REM-021)", () =>
{
  for (const frequency of ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"])
  {
    expect(new Reminder(state({ dueDate: "2999-01-10", recurrence: { frequency, interval: 3 } })).recurrence)
      .toEqual({ frequency, interval: 3 });
  }
  expect(
    new Reminder(
      state({ dueDate: "2999-01-10", recurrence: { frequency: "WEEKLY", interval: 1, weekdays: [1, 7] } }),
    ),
  )
    .toBeDefined();
  expect(() => new Reminder(state({ recurrence: { frequency: "DAILY", interval: 1 } }))).toThrow();
  expect(() =>
    new Reminder(state({ dueDate: "2999-01-10", recurrence: { frequency: "DAILY", interval: 0 } }))
  ).toThrow();
  expect(() =>
    new Reminder(
      state({ dueDate: "2999-01-10", recurrence: { frequency: "WEEKLY", interval: 1, weekdays: [0] } }),
    )
  ).toThrow();
  expect(() =>
    new Reminder(
      state({ dueDate: "2999-01-10", recurrence: { frequency: "DAILY", interval: 1, weekdays: [1] } }),
    )
  ).toThrow();
  expect(() => new Reminder(state({ dueDate: "2999-01-10", dailySummary: true }))).toThrow();
  expect(
    new Reminder(state({
      dueDate: "2999-01-10",
      dailySummary: true,
      recurrence: { frequency: "DAILY", interval: 1 },
    })).dailySummary,
  ).toBe(true);
});

it("says its alerts differ when the list, the due moment, the assignee, completion or an alert changed, and not for a title (REM-007, REM-010, REM-025)", () =>
{
  const base = new Reminder(state({
    dueDate: "2999-01-10",
    alerts: [{ kind: "AT", at: "2999-01-10T09:00", insistUntilConfirmed: false }],
  }));
  expect(base.alertsDifferFrom(base.edit(listId, { ...base.toJSON(), title: "Outro título" }))).toBe(false);
  expect(base.alertsDifferFrom(base.edit(randomUUID(), base.toJSON()))).toBe(true);
  expect(base.alertsDifferFrom(base.edit(listId, { ...base.toJSON(), dueTime: "10:00" }))).toBe(true);
  expect(base.alertsDifferFrom(base.edit(listId, { ...base.toJSON(), assigneeId: "person-2" }))).toBe(true);
  expect(base.alertsDifferFrom(base.edit(listId, { ...base.toJSON(), alerts: [] }))).toBe(true);
});
