import { CallerHeaderInvalid } from "@agentjarvix/sdk/access";
import { z } from "zod";

/** Whose kept documents a call is about. */
export interface KeptOwners
{
  /** The one that the call keeps, lists and forgets for: the group in a group's conversation, and the person otherwise. */
  readonly keeper: string;
  /** Everyone whose kept documents may answer: the group alone in a group, and otherwise the person and their groups. */
  readonly seen: readonly string[];
}

const maximumGroups = 256;
const OwnerSchema = z.uuid();
const GroupsSchema = z.array(OwnerSchema).max(maximumGroups);

const personHeader = "x-jarvix-runtime-person";
const groupHeader = "x-jarvix-runtime-group";
const personGroupsHeader = "x-jarvix-runtime-person-groups";

function valid<Value>(name: string, value: unknown, schema: z.ZodType<Value>): Value
{
  const read = schema.safeParse(value);
  if (!read.success) throw new CallerHeaderInvalid(name);
  return read.data;
}

/**
 * Reads the Runtime's own ids of who the conversation is with; null when it is with nobody. Only for a call of a trusted
 * client: any other could name a person who is not there. The person's groups, which may be none, have to be said: a
 * Runtime that does not say them does not say either that the conversation is a group's, and there the person's would
 * answer everybody.
 */
export function keptOwnersOf(header: (name: string) => string | undefined): KeptOwners | null
{
  const group = header(groupHeader);
  if (group !== undefined)
  {
    const keeper = valid(groupHeader, group, OwnerSchema);
    return { keeper, seen: [keeper] };
  }
  const person = header(personHeader);
  const groups = header(personGroupsHeader);
  if (person === undefined || groups === undefined) return null;
  const keeper = valid(personHeader, person, OwnerSchema);
  const named = groups === "" ? [] : groups.split(",").map((id) => id.trim());
  return { keeper, seen: [keeper, ...valid(personGroupsHeader, named, GroupsSchema)] };
}
