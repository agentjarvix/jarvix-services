import type { ReminderScope } from "../../domain/repositories/reminder/i-reminder-repository.ts";

/** A reminder's alert has come, for one recipient. */
export interface ReminderDuePayload
{
  readonly reminderId: string;
  readonly recipientId: string;
  readonly title: string;
  readonly dueAt: string;
  readonly insistUntilConfirmed: boolean;
}

/** The day's summary is due for one recipient: the summary is itself a recurring reminder. */
export interface DailySummaryPayload
{
  readonly reminderId: string;
  readonly recipientId: string;
  readonly dueAt: string;
}

/** A routine, such as a summary every Monday, whose time has come. */
export interface RoutinePayload
{
  readonly routineId: string;
  readonly recipientId: string;
  readonly title: string;
  readonly dueAt: string;
}

export interface ReminderDueEvent
{
  readonly event: "reminder.due";
  readonly payload: ReminderDuePayload;
}

export interface DailySummaryDueEvent
{
  readonly event: "reminder.daily_summary_due";
  readonly payload: DailySummaryPayload;
}

export interface RoutineDueEvent
{
  readonly event: "reminder.routine_due";
  readonly payload: RoutinePayload;
}

/** What happened in the reminders service that the application should know, with what it needs to act. */
export type ReminderEvent = ReminderDueEvent | DailySummaryDueEvent | RoutineDueEvent;

/**
 * A notice to the application. The key is the alert's idempotency key, so the same alert is the same notice however
 * many times it is repeated. The application decides whether and how to tell a person; this service never does.
 */
export interface ReminderNotice
{
  readonly scope: ReminderScope;
  readonly idempotencyKey: string;
  readonly occurredAt: string;
  readonly event: ReminderEvent;
}

/**
 * Hands a notice to the shared delivery, which signs it, keeps it until the application confirms it and repeats it.
 * That delivery comes from `@jarvix/sdk` and is not built here; until it exists nothing implements this. A secret is
 * never part of a notice: where one is needed, the delivery reads it through a reference.
 */
export interface IReminderNoticeDelivery
{
  deliver(notice: ReminderNotice): Promise<void>;
}
