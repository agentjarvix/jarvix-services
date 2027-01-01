import { randomUUID } from "node:crypto";
import { ReminderList } from "../../src/domain/entities/reminder/reminder-list.ts";
import { Reminder } from "../../src/domain/entities/reminder/reminder.ts";
import type {
  CompletedReminder,
  FiredTalkAlert,
  IReminderRepository,
  ReminderAlert,
  ReminderCallerFacts,
  ReminderEntry,
  ReminderFilter,
  ReminderNotice,
  ReminderOffer,
  ReminderOwner,
  ReminderRecipient,
  ReminderScope,
  ReminderTalkAlert,
  ReminderTalkTarget,
  ReminderTenantScope,
} from "../../src/domain/repositories/reminder/i-reminder-repository.ts";

interface Agent
{
  readonly lists: ReminderList[];
  readonly reminders: Map<string, Reminder>;
}

/** A person a test erased: the scope and person id the tool gave. */
export interface ErasedPerson
{
  readonly scope: ReminderScope;
  readonly personId: string;
}

/** A group a test erased: the scope and group id the tool gave. */
export interface ErasedGroup
{
  readonly scope: ReminderScope;
  readonly groupId: string;
}

/** An alert a test says waits for a person, to be fired for its recipient. */
export interface WaitingTalkAlert
{
  readonly recipientId: string;
  /** The person it waits for, or the provider when none. */
  readonly personId: string | null;
  readonly providerId?: string;
  readonly alert: FiredTalkAlert;
}

/**
 * The repository's contract kept in memory, keyed by the platform, the customer and the agent together, so a test of what the
 * door and the tools do needs no database. What a test of the store proves is proved against PostgreSQL instead.
 */
export class InMemoryReminders implements IReminderRepository
{
  readonly offers: ReminderOffer[] = [];
  private readonly agents = new Map<string, Agent>();

  private agent(scope: ReminderScope): Agent
  {
    const key = JSON.stringify([scope.platformId, scope.tenantId, scope.agentId]);
    const found = this.agents.get(key);
    if (found !== undefined) return found;
    const created: Agent = { lists: [], reminders: new Map() };
    this.agents.set(key, created);
    return created;
  }

  private visible(scope: ReminderScope, owners: readonly ReminderOwner[]): readonly ReminderList[]
  {
    return this.agent(scope).lists.filter((list) => owners.some((owner) => owner.id === list.ownerId));
  }

  private entry(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminder: Reminder,
  ): ReminderEntry | null
  {
    const list = this.visible(scope, owners).find((item) => item.id === reminder.listId);
    return list === undefined ? null : { reminder, list };
  }

  lists(scope: ReminderScope, owners: readonly ReminderOwner[]): Promise<readonly ReminderList[]>
  {
    return Promise.resolve(this.visible(scope, owners));
  }

  listNamed(scope: ReminderScope, owner: ReminderOwner, name: string): Promise<ReminderList>
  {
    const agent = this.agent(scope);
    const existing = agent.lists.find((list) =>
      list.ownerId === owner.id && list.name.toLowerCase() === name.trim().toLowerCase()
    );
    if (existing !== undefined) return Promise.resolve(existing);
    const list = new ReminderList({
      id: randomUUID(),
      name: name.trim(),
      ownerId: owner.id,
      ownerKind: owner.kind,
      createdAt: new Date().toISOString(),
    });
    agent.lists.push(list);
    return Promise.resolve(list);
  }

  /** The recipients each save was given. */
  readonly savedFor: (readonly ReminderRecipient[])[] = [];

  /** The Reminders saved, as the entities the tools built. */
  readonly saved: Reminder[] = [];

  save(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminder: Reminder,
    recipients: readonly ReminderRecipient[],
  ): Promise<Reminder>
  {
    this.savedFor.push(recipients);
    this.saved.push(reminder);
    if (!this.visible(scope, owners).some((list) => list.id === reminder.listId))
    {
      return Promise.reject(new Error("The Reminder list is not available to these owners"));
    }
    this.agent(scope).reminders.set(reminder.id, reminder);
    return Promise.resolve(reminder);
  }

  read(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderId: string,
  ): Promise<ReminderEntry | null>
  {
    const reminder = this.agent(scope).reminders.get(reminderId);
    return Promise.resolve(reminder === undefined ? null : this.entry(scope, owners, reminder));
  }

  async complete(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderId: string,
  ): Promise<CompletedReminder>
  {
    const found = await this.read(scope, owners, reminderId);
    if (found === null) throw new Error("The Reminder is not available to these owners");
    const done = new Reminder({ ...found.reminder.toJSON(), completedAt: new Date().toISOString() });
    this.agent(scope).reminders.set(done.id, done);
    // Only a daily recurrence has a next occurrence here; what the store computes for each kind is proved on PostgreSQL.
    const { recurrence, dueDate } = done;
    if (recurrence?.frequency !== "DAILY" || dueDate === null) return { reminder: done, next: null };
    const day = new Date(`${dueDate}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + recurrence.interval);
    const next = new Reminder({
      ...done.toJSON(),
      id: randomUUID(),
      dueDate: day.toISOString().slice(0, 10),
      completedAt: null,
    });
    this.agent(scope).reminders.set(next.id, next);
    return { reminder: done, next };
  }

  readonly assigned: string[] = [];

  /** The moment each Reminder's waiting repetition was moved to, by Reminder id; the fake keeps no others. */
  readonly insisted = new Map<string, string>();
  moveInsistence = true;

  insistAgain(_scope: ReminderScope, reminderId: string, _recipientId: string, at: string): Promise<boolean>
  {
    if (!this.moveInsistence) return Promise.resolve(false);
    this.insisted.set(reminderId, at);
    return Promise.resolve(true);
  }

  notifyAssignee(_scope: ReminderScope, reminderId: string): Promise<boolean>
  {
    this.assigned.push(reminderId);
    return Promise.resolve(true);
  }

  canAssign(scope: ReminderScope, listId: string, assigneeId: string): Promise<boolean>
  {
    const list = this.agent(scope).lists.find((item) => item.id === listId);
    if (list === undefined || list.ownerKind !== "GROUP") return Promise.resolve(false);
    const members = this.members.get(
      JSON.stringify([JSON.stringify([scope.platformId, scope.tenantId, scope.agentId]), list.ownerId]),
    )
      ?? [];
    return Promise.resolve(members.length === 0 || members.includes(assigneeId));
  }

  async delete(scope: ReminderScope, owners: readonly ReminderOwner[], reminderId: string): Promise<void>
  {
    if (await this.read(scope, owners, reminderId) === null) throw new Error("The Reminder is not available");
    this.agent(scope).reminders.delete(reminderId);
  }

  find(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    filter: ReminderFilter,
    limit: number,
  ): Promise<readonly ReminderEntry[]>
  {
    const entries: ReminderEntry[] = [];
    for (const reminder of this.agent(scope).reminders.values())
    {
      const entry = this.entry(scope, owners, reminder);
      if (entry === null || (reminder.proposedAt !== null) !== (filter.status === "PROPOSED")) continue;
      if (filter.listId !== undefined && reminder.listId !== filter.listId) continue;
      if (filter.caseId !== undefined && reminder.caseId !== filter.caseId) continue;
      if (filter.status === "OPEN" && reminder.completedAt !== null) continue;
      if (filter.status === "COMPLETED" && reminder.completedAt === null) continue;
      const due = reminder.dueDate;
      const outside = due === null
        ? filter.includeUndated !== true
        : (filter.dueFrom !== undefined && due < filter.dueFrom)
          || (filter.dueTo !== undefined && due > filter.dueTo);
      if ((filter.dueFrom !== undefined || filter.dueTo !== undefined) && outside) continue;
      entries.push(entry);
    }
    return Promise.resolve(entries.slice(0, limit));
  }

  askProposals(scope: ReminderScope, groupId: string, askedAt: string): Promise<readonly ReminderEntry[]>
  {
    const owners: readonly ReminderOwner[] = [{ id: groupId, kind: "GROUP" }];
    const asked: ReminderEntry[] = [];
    for (const reminder of [...this.agent(scope).reminders.values()])
    {
      if (this.entry(scope, owners, reminder) === null || reminder.proposedAt === null) continue;
      if (reminder.proposalAskedAt === null && reminder.proposedAt <= askedAt)
      {
        this.agent(scope).reminders.set(
          reminder.id,
          new Reminder({ ...reminder.toJSON(), proposalAskedAt: askedAt }),
        );
      }
      const entry = this.entry(scope, owners, this.agent(scope).reminders.get(reminder.id) ?? reminder);
      if (entry?.reminder.proposalAskedAt === askedAt) asked.push(entry);
    }
    return Promise.resolve(asked);
  }

  async acceptProposals(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderIds: readonly string[],
  ): Promise<readonly string[]>
  {
    const accepted: string[] = [];
    for (const id of reminderIds)
    {
      const reminder = (await this.read(scope, owners, id))?.reminder;
      if (reminder === undefined || reminder.proposedAt === null) continue;
      this.agent(scope).reminders.set(
        id,
        new Reminder({ ...reminder.toJSON(), proposedAt: null, proposalAskedAt: null }),
      );
      accepted.push(id);
    }
    return accepted;
  }

  async discardProposals(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    reminderIds: readonly string[] | null,
  ): Promise<readonly string[]>
  {
    const discarded = (await this.find(scope, owners, { status: "PROPOSED" }, 1000))
      .map((entry) => entry.reminder)
      .filter((reminder) =>
        reminderIds === null ? reminder.proposalAskedAt === null : reminderIds.includes(reminder.id)
      )
      .map((reminder) => reminder.id);
    for (const id of discarded) this.agent(scope).reminders.delete(id);
    return discarded;
  }

  alertsDue(): Promise<readonly ReminderAlert[]>
  {
    return Promise.resolve([]);
  }

  rescheduleRecipient(): Promise<number>
  {
    return Promise.resolve(0);
  }

  /** What a sweep test sets: the agents with something due, the one whose sweep fails and the notices to send. */
  dueScopes: readonly ReminderScope[] = [];
  failingAgent: string | null = null;
  dueNotices: readonly ReminderNotice[] = [];
  readonly attempted: string[] = [];

  scopesDue(): Promise<readonly ReminderScope[]>
  {
    return Promise.resolve(this.dueScopes);
  }

  sweep(scope: ReminderScope): Promise<number>
  {
    return scope.agentId === this.failingAgent
      ? Promise.reject(new Error("broken agent"))
      : Promise.resolve(2);
  }

  noticesDue(): Promise<readonly ReminderNotice[]>
  {
    return Promise.resolve(this.dueNotices);
  }

  noticeAttempted(
    scope: ReminderScope,
    noticeId: string,
    delivered: boolean,
    _now: string,
    retryAt: string | null,
  ): Promise<void>
  {
    this.attempted.push(`${scope.agentId}:${noticeId}`);
    if (delivered || retryAt === null) this.ended.push(noticeId);
    return Promise.resolve();
  }

  /** The notices whose attempts ended, delivered or dropped. */
  readonly ended: string[] = [];

  /** What the calls told, for a test to read: the latest zone of each person and members of each group. */
  readonly zones = new Map<string, string>();
  readonly members = new Map<string, readonly string[]>();
  readonly noted: ReminderCallerFacts[] = [];

  noteCaller(scope: ReminderScope, facts: ReminderCallerFacts): Promise<void>
  {
    this.noted.push(facts);
    const key = JSON.stringify([scope.platformId, scope.tenantId, scope.agentId]);
    if (facts.timeZone !== undefined) this.zones.set(JSON.stringify([key, facts.personId]), facts.timeZone);
    if (facts.groupId !== undefined && facts.groupMemberIds !== undefined)
    {
      this.members.set(JSON.stringify([key, facts.groupId]), [...new Set(facts.groupMemberIds)]);
    }
    return Promise.resolve();
  }

  recipients(
    scope: ReminderScope,
    owners: readonly ReminderOwner[],
    actorId: string,
    defaultZone: string,
  ): Promise<readonly ReminderRecipient[]>
  {
    const key = JSON.stringify([scope.platformId, scope.tenantId, scope.agentId]);
    const zoneOf = (personId: string): string =>
      this.zones.get(JSON.stringify([key, personId])) ?? defaultZone;
    return Promise.resolve(owners.flatMap((owner) =>
    {
      if (owner.kind === "PERSON")
      {
        return [{ ownerId: owner.id, recipientId: owner.id, timeZone: zoneOf(owner.id) }];
      }
      const people = this.members.get(JSON.stringify([key, owner.id])) ?? [];
      return [
        { ownerId: owner.id, recipientId: owner.id, timeZone: defaultZone },
        ...(people.length === 0 ? [actorId] : people).map((personId) => ({
          ownerId: owner.id,
          recipientId: personId,
          timeZone: zoneOf(personId),
        })),
      ];
    }));
  }

  offer(_scope: ReminderScope, offer: ReminderOffer): Promise<boolean>
  {
    this.offers.push(offer);
    return Promise.resolve(true);
  }

  /** What a test says is waiting: the alerts fire when the talked-with target and the recipient match. */
  readonly waitingTalk: WaitingTalkAlert[] = [];
  readonly fireCalls: string[] = [];

  fireTalkAlerts(
    scope: ReminderScope,
    recipientId: string,
    target: ReminderTalkTarget,
    groupId: string | null,
  ): Promise<readonly FiredTalkAlert[]>
  {
    this.fireCalls.push(
      `${recipientId}:${target.personId ?? ""}:${target.providerId ?? ""}:${groupId ?? ""}`,
    );
    const members = groupId === null
      ? null
      : this.members.get(
        JSON.stringify([JSON.stringify([scope.platformId, scope.tenantId, scope.agentId]), groupId]),
      )
        ?? [];
    const hit = this.waitingTalk.filter((item) =>
      (target.personId !== null && item.personId === target.personId
        || target.providerId !== null && item.providerId === target.providerId)
      && (members === null
        ? item.recipientId === recipientId
        : item.recipientId !== target.personId && members.includes(item.recipientId))
    );
    for (const item of hit) this.waitingTalk.splice(this.waitingTalk.indexOf(item), 1);
    return Promise.resolve(hit.map((item) => item.alert));
  }

  talkAlertsWaiting(): Promise<readonly ReminderTalkAlert[]>
  {
    return Promise.resolve([]);
  }

  /** The people a test erased, as the scope and person id the tool gave. */
  readonly erasedPeople: ErasedPerson[] = [];

  erasePerson(scope: ReminderScope, personId: string): Promise<number>
  {
    this.erasedPeople.push({ scope, personId });
    return Promise.resolve(0);
  }

  /** The groups a test erased, as the scope and group id the tool gave. */
  readonly erasedGroups: ErasedGroup[] = [];

  eraseGroup(scope: ReminderScope, groupId: string): Promise<number>
  {
    this.erasedGroups.push({ scope, groupId });
    return Promise.resolve(0);
  }

  /** The agents a test erased, as the scope the tool gave. */
  readonly erasedAgents: ReminderScope[] = [];

  eraseAgent(scope: ReminderScope): Promise<number>
  {
    this.erasedAgents.push(scope);
    return Promise.resolve(0);
  }

  /** The customers a test erased, as the scope the tool gave. */
  readonly erasedTenants: ReminderTenantScope[] = [];

  eraseTenant(scope: ReminderTenantScope): Promise<void>
  {
    this.erasedTenants.push(scope);
    return Promise.resolve();
  }
}
