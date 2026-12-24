import { z } from "zod";

export const RegionKindSchema = z.enum(["COUNTRY", "STATE", "CITY", "NEIGHBORHOOD"]);
export type RegionKind = z.infer<typeof RegionKindSchema>;

const RegionOvertureSchema = z.strictObject({
  divisionId: z.string().min(1),
  release: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/u),
  sourceName: z.string().min(1),
  aliases: z.array(z.string().min(1)),
  boundaryDigest: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
});

type RegionState = Readonly<z.infer<typeof Region.schema>>;

export class Region implements RegionState
{
  static readonly schema = z.strictObject({
    id: z.uuidv7(),
    name: z.string().min(1),
    kind: RegionKindSchema,
    parentId: z.uuidv7().nullable(),
    municipalityCode: z.string().nullable(),
    countryCode: z.string().regex(/^[A-Z]{2}$/u).nullable().default(null),
    overture: RegionOvertureSchema.nullable().default(null),
    createdAt: z.iso.datetime({ offset: true }),
    deletedAt: z.iso.datetime({ offset: true }).nullable().default(null),
  }).superRefine((region, context) =>
  {
    if ((region.kind === "COUNTRY") !== (region.parentId === null) || region.parentId === region.id)
    {
      context.addIssue({ code: "custom", path: ["parentId"], message: "Region hierarchy is inconsistent." });
    }
    if (region.municipalityCode !== null && region.kind !== "CITY")
    {
      context.addIssue({
        code: "custom",
        path: ["municipalityCode"],
        message: "Municipality codes belong to cities.",
      });
    }
    if (region.countryCode !== null && region.kind !== "COUNTRY")
    {
      context.addIssue({
        code: "custom",
        path: ["countryCode"],
        message: "Country codes belong to countries.",
      });
    }
    if (region.overture !== null && region.kind !== "CITY")
    {
      context.addIssue({
        code: "custom",
        path: ["overture"],
        message: "Division references belong to cities.",
      });
    }
  });

  declare readonly id: RegionState["id"];
  declare readonly name: RegionState["name"];
  declare readonly kind: RegionState["kind"];
  declare readonly parentId: RegionState["parentId"];
  declare readonly municipalityCode: RegionState["municipalityCode"];
  declare readonly countryCode: RegionState["countryCode"];
  declare readonly overture: RegionState["overture"];
  declare readonly createdAt: RegionState["createdAt"];
  declare readonly deletedAt: RegionState["deletedAt"];

  constructor(state: unknown)
  {
    Object.assign(this, Region.schema.parse(state));
    Object.freeze(this);
  }

  contains(region: Region, ancestry: readonly Region[] = []): boolean
  {
    const parents = new Map(ancestry.map((ancestor) => [ancestor.id, ancestor]));
    const visited = new Set<string>();
    let current: Region | undefined = region;
    while (current !== undefined)
    {
      if (current.id === this.id) return true;
      if (visited.has(current.id)) throw new Error("Region ancestry contains a cycle");
      visited.add(current.id);
      if (current.parentId === this.id) return true;
      current = current.parentId === null ? undefined : parents.get(current.parentId);
    }
    return false;
  }

  toJSON(): RegionState
  {
    return Region.schema.parse(this);
  }
}
