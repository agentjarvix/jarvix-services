import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApplicationIdSchema } from "../../services/reminder/application-id.ts";
import { ReminderRecurrenceSchema } from "../../services/reminder/reminder-recurrence.ts";

type RoutineState = Readonly<z.infer<typeof Routine.schema>>;
/** What a person says about a routine; its identity, owner and author come from code. */
type RoutineContent = Omit<RoutineState, "id" | "ownerId" | "ownerKind" | "createdById">;

/**
 * A piece of work the application does by itself at a set time, again and again, and whose result it sends. It belongs to a
 * person or to a Group, and runs on behalf of who created it.
 */
export class Routine implements RoutineState
{
  static readonly schema = z.strictObject({
    id: z.uuid(),
    ownerId: ApplicationIdSchema,
    ownerKind: z.enum(["PERSON", "GROUP"]),
    /** Null once they were erased. */
    createdById: ApplicationIdSchema.nullable(),
    name: z.string().trim().min(1).max(200),
    /** What to do, in the person's own words. */
    instructions: z.string().trim().min(1).max(4000),
    /** The local day it counts from. */
    startsOn: z.iso.date(),
    /** The local time it runs at. */
    runTime: z.iso.time({ precision: -1 }),
    recurrence: ReminderRecurrenceSchema,
    /** Whether the results of a Group's routine go in private to who created it; false for a person's, where they always do. */
    resultsInPrivate: z.boolean(),
  }).refine((routine) => routine.ownerKind === "GROUP" || !routine.resultsInPrivate, {
    error: "Only a Group's routine chooses between the Group and private.",
    path: ["resultsInPrivate"],
  });

  declare readonly id: RoutineState["id"];
  declare readonly ownerId: RoutineState["ownerId"];
  declare readonly ownerKind: RoutineState["ownerKind"];
  declare readonly createdById: RoutineState["createdById"];
  declare readonly name: RoutineState["name"];
  declare readonly instructions: RoutineState["instructions"];
  declare readonly startsOn: RoutineState["startsOn"];
  declare readonly runTime: RoutineState["runTime"];
  declare readonly recurrence: RoutineState["recurrence"];
  declare readonly resultsInPrivate: RoutineState["resultsInPrivate"];

  constructor(state: unknown)
  {
    Object.assign(this, Routine.schema.parse(state));
    Object.freeze(this);
  }

  /** A new routine of a person or a Group. */
  static create(
    ownerId: string,
    ownerKind: RoutineState["ownerKind"],
    content: RoutineContent,
    createdById: string,
  ): Routine
  {
    return new Routine({ ...content, id: randomUUID(), ownerId, ownerKind, createdById });
  }

  /** The same routine with what the person changed. */
  edit(content: RoutineContent): Routine
  {
    return new Routine({ ...this.toJSON(), ...content });
  }

  toJSON(): RoutineState
  {
    return Routine.schema.parse(this);
  }
}
