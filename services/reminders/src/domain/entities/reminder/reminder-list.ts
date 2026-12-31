import { z } from "zod";
import { ExternalIdSchema } from "../../services/reminder/external-id.ts";

type ReminderListState = Readonly<z.infer<typeof ReminderList.schema>>;

/** A list of Reminders, such as "Compras" or "Casa", that belongs to one person or to the whole of one group. */
export class ReminderList implements ReminderListState
{
  static readonly schema = z.strictObject({
    id: z.uuid(),
    name: z.string().trim().min(1),
    ownerId: ExternalIdSchema,
    ownerKind: z.enum(["PERSON", "GROUP"]),
    createdAt: z.iso.datetime({ offset: true }),
  });

  declare readonly id: ReminderListState["id"];
  declare readonly name: ReminderListState["name"];
  declare readonly ownerId: ReminderListState["ownerId"];
  declare readonly ownerKind: ReminderListState["ownerKind"];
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
