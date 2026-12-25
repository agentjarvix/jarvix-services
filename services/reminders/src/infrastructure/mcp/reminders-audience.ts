import type { ServiceCaller } from "@agentjarvix/sdk/access";
import type {
  ReminderOwner,
  ReminderScope,
} from "../../domain/repositories/reminder/i-reminder-repository.ts";

/**
 * Whose reminders a call works with, in the application's own ids: its application and tenant, the owners whose lists
 * it reads, and who acts. Everything is keyed by the application and the tenant together, never by the tenant alone.
 */
export interface ReminderAudience
{
  readonly scope: ReminderScope;
  readonly owners: readonly ReminderOwner[];
  /** The owner of a list the call creates. */
  readonly owner: ReminderOwner;
  readonly actorId: string;
}

/**
 * A group's conversation works with that group's lists and creates lists for the group; a person's own conversation
 * works with their lists and those of the groups the call says they are in, and creates lists for them. A call on nobody's behalf has none: reminders are kept for an
 * identified person. `run` is information, never a condition.
 */
export function reminderAudience(caller: ServiceCaller): ReminderAudience | null
{
  if (caller.personId === undefined) return null;
  const scope: ReminderScope = { applicationId: caller.applicationId, tenantId: caller.tenantId };
  const owner: ReminderOwner = caller.groupId === undefined
    ? { id: caller.personId, kind: "PERSON" }
    : { id: caller.groupId, kind: "GROUP" };
  const groups: readonly ReminderOwner[] = caller.groupId === undefined
    ? (caller.personGroupIds ?? []).map((id): ReminderOwner => ({ id, kind: "GROUP" }))
    : [];
  return { scope, owners: [owner, ...groups], owner, actorId: caller.personId };
}
