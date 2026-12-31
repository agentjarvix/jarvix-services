import type {
  ReminderOwner,
  ReminderScope,
} from "../../domain/repositories/reminder/i-reminder-repository.ts";
import type { CustomerCaller } from "./customer-caller.ts";

/**
 * Whose reminders a call works with, in the platform's own ids: its platform, customer and agent, the owners whose lists
 * it reads, and who acts. Everything is keyed by the platform, the customer and the agent together, never by the agent alone.
 */
export interface ReminderGroupAudience
{
  readonly scope: ReminderScope;
  readonly owners: readonly ReminderOwner[];
  /** The owner of a list the call creates. */
  readonly owner: ReminderOwner;
  /** Who acts, when the call names a person. */
  readonly actorId?: string;
}

/** A call made for a person, who acts. */
export interface ReminderAudience extends ReminderGroupAudience
{
  readonly actorId: string;
}

/**
 * A group's conversation works with that group's lists and creates lists for the group; a person's own conversation
 * works with their lists and those of the groups the call says they are in, and creates lists for them. A call on nobody's behalf has none: reminders are kept for an
 * identified person. `run` is information, never a condition.
 */
export function reminderAudience(caller: CustomerCaller): ReminderAudience | null
{
  if (caller.personId === undefined) return null;
  const scope: ReminderScope = {
    platformId: caller.platformId,
    tenantId: caller.tenantId,
    agentId: caller.agentId,
  };
  const owner: ReminderOwner = caller.groupId === undefined
    ? { id: caller.personId, kind: "PERSON" }
    : { id: caller.groupId, kind: "GROUP" };
  const groups: readonly ReminderOwner[] = caller.groupId === undefined
    ? (caller.personGroupIds ?? []).map((id): ReminderOwner => ({ id, kind: "GROUP" }))
    : [];
  return { scope, owners: [owner, ...groups], owner, actorId: caller.personId };
}

/**
 * What the platform's own path works with: the audience of a person, or, for a call that names only a group, that
 * group as the owner with nobody acting, as Jarvix's own closing of a Case and talking in a group act on no person. The
 * model's path never takes it.
 */
export function reminderPlatformAudience(caller: CustomerCaller): ReminderGroupAudience | null
{
  const person = reminderAudience(caller);
  if (person !== null) return person;
  if (caller.groupId === undefined) return null;
  const owner: ReminderOwner = { id: caller.groupId, kind: "GROUP" };
  return {
    scope: { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId },
    owners: [owner],
    owner,
  };
}
