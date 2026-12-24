import { z } from "zod";
import { ApplicationIdSchema } from "../../services/reminder/application-id.ts";

type ReminderListState = Readonly<z.infer<typeof ReminderList.schema>>;

/** A list of Reminders, such as "Compras" or "Casa", that belongs to one person or to the whole of one group. */
export class ReminderList implements ReminderListState
{
  static readonly schema = z.strictObject({
    id: z.uuid(),
    name: z.string().trim().min(1),
    ownerId: ApplicationIdSchema,
    ownerKind: z.enum(["PERSON", "GROUP"]),
    sections: z.array(z.string().trim().min(1)).readonly(),
    createdAt: z.iso.datetime({ offset: true }),
  });

  declare readonly id: ReminderListState["id"];
  declare readonly name: ReminderListState["name"];
  declare readonly ownerId: ReminderListState["ownerId"];
  declare readonly ownerKind: ReminderListState["ownerKind"];
  declare readonly sections: ReminderListState["sections"];
  declare readonly createdAt: ReminderListState["createdAt"];

  constructor(state: unknown)
  {
    Object.assign(this, ReminderList.schema.parse(state));
    Object.freeze(this);
  }

  toJSON(): ReminderListState
  {
    return ReminderList.schema.parse(this);
  }
}
