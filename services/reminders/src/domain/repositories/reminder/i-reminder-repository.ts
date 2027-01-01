import type { ReminderList } from "../../entities/reminder/reminder-list.ts";
import type { Reminder } from "../../entities/reminder/reminder.ts";

/** A customer as a whole: the platform that asked and the customer it names, whichever agent kept what is erased. */
export interface ReminderTenantScope
{
  readonly platformId: string;
  readonly tenantId: string;
}

/**
 * Whom every call acts for: the platform that asked, the customer it names and that customer's agent. An agent's id is its
 * own only within its customer. Nothing outside the three is visible.
 */
export interface ReminderScope extends ReminderTenantScope
{
  readonly agentId: string;
}

/** A call that is for one agent, or, with no agent, for the customer as a whole. */
export interface ReminderCallScope extends ReminderTenantScope
{
  readonly agentId?: string;
}

/** The owner of a list: one person or one group, as the platform names it. */
export interface ReminderOwner
{
  readonly id: string;
  readonly kind: "PERSON" | "GROUP";
}

/**
 * Whom an alert may reach and in which time zone, as the platform says it: the owner of a list, and who receives its
 * alerts. For a person's list that is the owner itself. For a group's it is the group, with the zone that counts where
 * that of the Reminder's creator is not kept, and each member, for an alert that reaches one of them in private.
 */
export interface ReminderRecipient
{
  readonly ownerId: string;
  readonly recipientId: string;
  readonly timeZone: string;
}

/**
 * What a call says about its caller, as the platform last knew it. A time zone, groups or members that the call
 * does not give were not told, which keeps what is already kept; an empty list of members says the group has none.
 */
export interface ReminderCallerFacts
{
  readonly personId: string;
  readonly timeZone?: string;
  /** Given with the members of that group, in the call of a group's conversation. */
  readonly groupId?: string;
  readonly groupMemberIds?: readonly string[];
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
  /** Only the Reminders of this case. */
  readonly caseId?: string;
  /** PROPOSED asks for the proposals alone, which no other status returns. */
  readonly status: "OPEN" | "COMPLETED" | "ALL" | "PROPOSED";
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

/** A WHEN_TALKING alert that fired, and the notice that tells the platform. */
export interface FiredTalkAlert
{
  readonly reminderId: string;
  readonly alertIndex: number;
  readonly title: string;
  readonly targetName: string;
  readonly noticeId: string;
}

/** A notice kept to be sent: the event's id, its text as it is sent, and how many attempts failed so far. */
export interface ReminderNotice
{
  readonly id: string;
  readonly body: string;
  readonly attempts: number;
}

/** What an input of a group shows as a pending item, offered to its sender. */
export interface ReminderOffer
{
  readonly senderId: string;
  readonly groupId: string;
  readonly sourceMessageId: string;
  readonly title: string;
  readonly status: string | null;
  readonly listName: string;
}

export interface ReminderWindow
{
  readonly start: string;
  readonly end: string;
}

/**
 * Every call names its scope and the owners it acts for: a list or a Reminder of another owner is as absent as one of
 * another agent. Nothing here schedules or delivers an alert.
 */
export interface IReminderRepository
{
  lists(scope: ReminderScope, owners: readonly ReminderOwner[]): Promise<readonly ReminderList[]>;
  /** The owner's list with that name, ignoring case, created when it does not exist yet. */
  listNamed(scope: ReminderScope, owner: ReminderOwner, name: string): Promise<ReminderList>;
  /**
   * Create or update a Reminder on a list of one of the owners. Its alerts are worked out now, for the recipients the
   * platform names, and replace the unsent ones. A new proposal has none: a notice of it is kept for the platform
   * instead. Saving never asks about a proposal, accepts it or proposes a Reminder again.
   */
  save(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminder: Reminder,
    recipients: readonly ReminderRecipient[],
  ): Promise<Reminder>;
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
    recipients: readonly ReminderRecipient[],
  ): Promise<CompletedReminder>;
  /**
   * Whether a person can be assigned on a list: only a group's list, and only a member of that group, as the
   * platform last told its members; a group whose members were never told accepts any assignee.
   */
  canAssign(scope: ReminderScope, listId: string, assigneeId: string): Promise<boolean>;
  /**
   * Move the repetition an insisting alert keeps for a recipient to a local date and time (YYYY-MM-DDTHH:mm) in a time
   * zone; whether one was moved. It never creates one, and a Reminder completed has none.
   */
  insistAgain(
    scope: ReminderScope,
    reminderId: string,
    recipientId: string,
    at: string,
    timeZone: string,
  ): Promise<boolean>;
  /** Keep a notice that a Reminder was assigned to its assignee, to be sent to the platform; whether it was kept. */
  notifyAssignee(scope: ReminderScope, reminderId: string): Promise<boolean>;
  /** Delete a Reminder with its subtasks. */
  delete(scope: ReminderScope, owners: readonly ReminderOwner[], reminderId: string): Promise<void>;
  find(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    filter: ReminderFilter,
    limit: number,
  ): Promise<readonly ReminderEntry[]>;
  /**
   * Mark as asked at `askedAt` the proposals of a Group heard by then and not asked yet. It returns every one asked at
   * that moment, so asking again with the same moment gives the same ones.
   */
  askProposals(scope: ReminderScope, groupId: string, askedAt: string): Promise<readonly ReminderEntry[]>;
  /** Make ordinary Reminders of these proposals of the owners, with their alerts; the ids of those still waiting. */
  acceptProposals(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderIds: readonly string[],
    recipients: readonly ReminderRecipient[],
  ): Promise<readonly string[]>;
  /** Delete these proposals of the owners, or, with null, every one not asked yet; the ids of those deleted. */
  discardProposals(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderIds: readonly string[] | null,
  ): Promise<readonly string[]>;
  /** The unsent alerts of the owners' Reminders that fall in a window, as they were worked out when written. */
  alertsDue(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    window: ReminderWindow,
  ): Promise<readonly ReminderAlert[]>;
  /**
   * Offer what an input of a group shows as a pending item to its sender: a notice to the platform, which asks them.
   * Offered again before it is delivered, it is rewritten; an input already offered offers nothing more.
   */
  offer(scope: ReminderScope, offer: ReminderOffer): Promise<boolean>;
  /**
   * Keep what a call says about its caller: the person's latest time zone, and the latest members of the group of a
   * group's call. Unsent alerts of what changed are worked out again, for the recipients the kept facts name, with
   * `defaultZone` for a person whose zone is not known.
   */
  noteCaller(scope: ReminderScope, facts: ReminderCallerFacts, defaultZone: string): Promise<void>;
  /**
   * Whom the alerts of the owners' lists may reach: a person's list its person, in their time zone; a group's, the group
   * in `defaultZone`, and its kept members, or the actor alone when none are kept, each in their own;
   * `defaultZone` also where a zone is not known.
   */
  recipients(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    actorId: string,
    defaultZone: string,
  ): Promise<readonly ReminderRecipient[]>;
  /** A person's time zone changed: work out their unsent alerts again; how many Reminders it touched. */
  rescheduleRecipient(
    scope: ReminderScope,
    recipientId: string,
    recipients: readonly ReminderRecipient[],
  ): Promise<number>;
  /** Every platform and agent with an alert or a routine due, or a proposal to delete, for a sweep that starts from nobody. */
  scopesDue(now: string): Promise<readonly ReminderScope[]>;
  /**
   * Tell the platform of every alert and every routine's run due at `now` of the scope: each is marked and its notice
   * is kept, in the same transaction, so a restart neither loses nor repeats it. How many it notified. It also deletes the
   * proposals asked 24 hours before with no answer, and those never asked in 48.
   */
  sweep(scope: ReminderScope, now: string, limit: number): Promise<number>;
  /**
   * Claims up to `limit` notices of the scope that are to be sent at `now`: each one taken is put `leaseSeconds` ahead,
   * so that no other sweep takes it while this one sends. The lease has to cover sending everything claimed at once; a
   * sweep that dies leaves its notices to come back when the lease ends.
   */
  noticesDue(
    scope: ReminderScope,
    now: string,
    limit: number,
    leaseSeconds: number,
  ): Promise<readonly ReminderNotice[]>;
  /**
   * What an attempt to send a notice came to: delivered, or when to try again, none once the attempts are over. The
   * notice of a daily summary that was delivered, or whose attempts are over, moves that summary to its next day, from
   * today in its recipient's time zone (`defaultZone` where it is not known).
   */
  noticeAttempted(
    scope: ReminderScope,
    noticeId: string,
    delivered: boolean,
    now: string,
    retryAt: string | null,
    defaultZone: string,
  ): Promise<void>;
  /** The alerts waiting for their person to talk with the target, of the owners' Reminders. */
  talkAlertsWaiting(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    target: ReminderTalkTarget,
  ): Promise<readonly ReminderTalkAlert[]>;
  /**
   * Fire, once each, the alerts of a person that are waiting for whom they talked with: each is marked fired and kept
   * as a notice for the platform, together. An alert that fired is not fired again until its target changes.
   * In a group's conversation (its id given) a person talked with fires the alerts waiting for them for every other
   * member of the group, not only for the caller; a provider talking in a group fires for every member.
   */
  fireTalkAlerts(
    scope: ReminderScope,
    recipientId: string,
    target: ReminderTalkTarget,
    groupId: string | null,
  ): Promise<readonly FiredTalkAlert[]>;
  /** Erase a person: their lists, their assignments and the WHEN_TALKING alerts they set. How many lists went. */
  erasePerson(scope: ReminderScope, personId: string): Promise<number>;
  /** Erase a deleted group: the lists it owns with their Reminders and the members told of it. How many lists went. */
  eraseGroup(scope: ReminderScope, groupId: string): Promise<number>;
  /** Erase an agent: every list, Reminder, alert, notice, zone and group member it holds. How many rows went; asking again changes nothing. */
  eraseAgent(scope: ReminderScope): Promise<number>;
  /**
   * Erase a customer: everything that every agent of the platform and the customer of the scope holds. It reaches the
   * agents that the scope does not name, which is what the last agent's step needs. Asking again changes nothing.
   */
  eraseTenant(scope: ReminderTenantScope): Promise<void>;
}
