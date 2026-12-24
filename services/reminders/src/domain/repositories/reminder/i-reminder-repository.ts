import type { ReminderList } from "../../entities/reminder/reminder-list.ts";
import type { Reminder } from "../../entities/reminder/reminder.ts";

/** Whom every call acts for: the application that asked and the tenant it names. Nothing outside it is visible. */
export interface ReminderScope
{
  readonly applicationId: string;
  readonly tenantId: string;
}

/** The owner of a list: one person or one group, as the application names it. */
export interface ReminderOwner
{
  readonly id: string;
  readonly kind: "PERSON" | "GROUP";
}

/**
 * Who an alert reaches and in which time zone, as the application says it: the owner of a list, and the person who
 * receives its alerts, which is the owner itself for a person's list and each member for a group's.
 */
export interface ReminderRecipient
{
  readonly ownerId: string;
  readonly recipientId: string;
  readonly timeZone: string;
}

/** A Reminder with the list it is on. */
export interface ReminderEntry
{
  readonly reminder: Reminder;
  readonly list: ReminderList;
}

/** A completed Reminder and, for a recurring one, the next occurrence its completion created. */
export interface CompletedReminder
{
  readonly reminder: Reminder;
  readonly next: Reminder | null;
}

/** Which Reminders a query asks for; every given condition applies. */
export interface ReminderFilter
{
  readonly listId?: string;
  readonly status: "OPEN" | "COMPLETED" | "ALL";
  /** The first and last due dates, inclusive, as local dates. */
  readonly dueFrom?: string;
  readonly dueTo?: string;
  /** Whether Reminders with no due date pass the due date conditions too, as a day's summary lists them. */
  readonly includeUndated?: boolean;
  /** Words found in the title or notes. */
  readonly text?: string;
}

/** A time to alert, for one recipient of one Reminder; the key is the same for the same alert wherever it is asked. */
export interface ReminderAlert
{
  readonly reminderId: string;
  readonly recipientId: string;
  readonly dueAt: string;
  readonly insistUntilConfirmed: boolean;
  readonly idempotencyKey: string;
}

/** An alert that waits for its person to talk with someone. */
export interface ReminderTalkAlert
{
  readonly reminderId: string;
  readonly alertIndex: number;
  readonly recipientId: string;
  readonly idempotencyKey: string;
}

/** Who was talked with: one person or one provider. */
export interface ReminderTalkTarget
{
  readonly personId: string | null;
  readonly providerId: string | null;
}

export interface ReminderWindow
{
  readonly start: string;
  readonly end: string;
}

/**
 * Every call names its scope and the owners it acts for: a list or a Reminder of another owner is as absent as one of
 * another tenant. Nothing here schedules or delivers an alert.
 */
export interface IReminderRepository
{
  lists(scope: ReminderScope, owners: readonly ReminderOwner[]): Promise<readonly ReminderList[]>;
  /** The owner's list with that name, ignoring case, created when it does not exist yet. */
  listNamed(scope: ReminderScope, owner: ReminderOwner, name: string): Promise<ReminderList>;
  /** Create or update a Reminder on a list of one of the owners. */
  save(scope: ReminderScope, owners: readonly ReminderOwner[], reminder: Reminder): Promise<Reminder>;
  read(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderId: string,
  ): Promise<ReminderEntry | null>;
  /**
   * Complete a Reminder; a recurring one's next occurrence is created, the first one on or after completerToday, a
   * local date. Completing it again changes nothing and creates no other occurrence.
   */
  complete(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderId: string,
    completerToday: string,
  ): Promise<CompletedReminder>;
  /** Delete a Reminder with its subtasks. */
  delete(scope: ReminderScope, owners: readonly ReminderOwner[], reminderId: string): Promise<void>;
  find(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    filter: ReminderFilter,
    limit: number,
  ): Promise<readonly ReminderEntry[]>;
  /** The alerts of the owners' open Reminders that fall in a window, for the recipients the application names. */
  alertsDue(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    window: ReminderWindow,
    recipients: readonly ReminderRecipient[],
  ): Promise<readonly ReminderAlert[]>;
  /** The alerts waiting for their person to talk with the target, of the owners' Reminders. */
  talkAlertsWaiting(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    target: ReminderTalkTarget,
  ): Promise<readonly ReminderTalkAlert[]>;
  /** Move a daily summary to its next day after an alert of its current day ended; whether it moved or ended. */
  advanceDailySummary(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderId: string,
    endedIdempotencyKey: string,
    recipients: readonly ReminderRecipient[],
    recipientToday: string,
  ): Promise<boolean>;
  /** Erase a person: their lists, their assignments and the WHEN_TALKING alerts they set. How many lists went. */
  erasePerson(scope: ReminderScope, personId: string): Promise<number>;
}
