import { positionValue } from "@jarvix/ingestion-kit/overture-values";
import { wkbToGeojson } from "hyparquet/src/wkb.js";
import { z } from "zod";
import type {
  OvertureCityReference,
  OvertureLandAreaReference,
} from "../postgresql/catalog/postgresql-regions.ts";

const DivisionSchema = z.object({
  id: z.string().min(1),
  subtype: z.string().min(1),
  country: z.string().regex(/^[A-Z]{2}$/u).nullable(),
  region: z.string().nullish().transform((region) => region ?? null),
  parent_division_id: z.string().nullable(),
  names: z.object({
    primary: z.string().min(1),
    common: z.record(z.string(), z.string().min(1)).nullish(),
    rules: z.array(z.object({ value: z.string().min(1) })).nullish(),
  }),
  sources: z.array(z.object({
    dataset: z.string().nullish(),
    record_id: z.string().nullish(),
  })).nullish(),
});
const DivisionsSchema = z.array(DivisionSchema);
const LandAreaIdentity = z.object({
  division_id: z.string().min(1),
  is_land: z.boolean().nullish(),
  subtype: z.string(),
  region: z.string().nullish(),
});
const supportedAncestorSubtypes = new Set([
  "country",
  "dependency",
  "macroregion",
  "region",
  "macrocounty",
  "county",
  "localadmin",
]);
export type OvertureDivisionRow = z.output<typeof DivisionSchema>;

export interface OvertureDivisionIdentity
{
  readonly wikidataIds: readonly string[];
  readonly osmRelationIds: readonly string[];
}

export interface OvertureSourceCity extends OvertureCityReference
{
  readonly identity: OvertureDivisionIdentity;
}

export function overtureDivisionIdentity(division: OvertureDivisionRow): OvertureDivisionIdentity
{
  const wikidataIds = new Set<string>();
  const osmRelationIds = new Set<string>();
  for (const source of division.sources ?? [])
  {
    const record = source.record_id;
    if (record === null || record === undefined) continue;
    const dataset = source.dataset?.toLowerCase();
    if (dataset === "wikidata" && /^Q[1-9]\d*$/u.test(record)) wikidataIds.add(record);
    if (dataset === "openstreetmap")
    {
      const relation = /^r([1-9]\d*)(?:@\d+)?$/u.exec(record)?.[1];
      if (relation !== undefined) osmRelationIds.add(relation);
    }
  }
  return { wikidataIds: [...wikidataIds], osmRelationIds: [...osmRelationIds] };
}
export function parseDivisionsExtract(rows: readonly unknown[]): OvertureDivisionRow[]
{
  return DivisionsSchema.parse(rows);
}

export function readOvertureLandArea(value: unknown, geometry: unknown): OvertureLandAreaReference | null
{
  const row = LandAreaIdentity.parse(value);
  if (
    row.is_land !== true
    || (row.subtype !== "locality" && !(row.subtype === "region" && row.region === "BR-DF"))
  )
  {
    return null;
  }
  if (!(geometry instanceof Uint8Array)) return { divisionId: row.division_id, wkb: null };
  try
  {
    const reader = {
      view: new DataView(geometry.buffer, geometry.byteOffset, geometry.byteLength),
      offset: 0,
    };
    const decoded = wkbToGeojson(reader);
    const polygons = decoded.type === "Polygon"
      ? [decoded.coordinates]
      : decoded.type === "MultiPolygon"
      ? decoded.coordinates
      : [];
    if (reader.offset !== geometry.byteLength || polygons.length === 0)
    {
      return { divisionId: row.division_id, wkb: null };
    }
    const valid = polygons.every((polygon) =>
      polygon.length > 0 && polygon.every((ring) =>
      {
        const positions = ring.map(positionValue);
        const first = positions[0];
        const last = positions.at(-1);
        return positions.length >= 4 && first?.[0] === last?.[0] && first?.[1] === last?.[1];
      })
    );
    return { divisionId: row.division_id, wkb: valid ? geometry : null };
  }
  catch
  {
    return { divisionId: row.division_id, wkb: null };
  }
}

export async function collectOvertureCityReferences(
  batches: AsyncIterable<readonly OvertureDivisionRow[]> | Iterable<readonly OvertureDivisionRow[]>,
): Promise<OvertureSourceCity[]>
{
  const divisions = new Map<string, OvertureDivisionRow>();
  for await (const batch of batches)
  {
    for (const division of batch)
    {
      if (division.subtype !== "locality" && !supportedAncestorSubtypes.has(division.subtype)) continue;
      if (divisions.has(division.id)) throw new Error(`Repeated Division ${division.id}`);
      divisions.set(division.id, division);
    }
  }
  const references: OvertureSourceCity[] = [];
  for (const division of divisions.values())
  {
    const brasilia = division.subtype === "region" && division.region === "BR-DF";
    if ((division.subtype !== "locality" && !brasilia) || division.country === null) continue;
    let ancestor = division;
    let subdivision: OvertureDivisionRow | null = brasilia ? division : null;
    const seen = new Set([division.id]);
    while (
      ancestor.subtype !== "country"
      && !(ancestor.subtype === "dependency" && ancestor.country === division.country)
    )
    {
      const parentId = ancestor.parent_division_id;
      const parent = parentId === null ? undefined : divisions.get(parentId);
      if (parent === undefined || seen.has(parent.id))
      {
        throw new Error(`Invalid ancestry for Division ${division.id}: ${parentId ?? "missing parent"}`);
      }
      seen.add(parent.id);
      if (
        (division.region !== null && parent.region === division.region
          && supportedAncestorSubtypes.has(parent.subtype) && parent.subtype !== "country"
          && parent.subtype !== "dependency")
        || (division.region === null && (parent.subtype === "region" || parent.subtype === "macroregion"))
      ) subdivision = parent;
      ancestor = parent;
    }
    if (
      ancestor.country !== division.country
      || (subdivision === null && division.region !== null && division.region !== ancestor.region)
    )
    {
      throw new Error(`Incompatible geography for Division ${division.id}`);
    }
    references.push({
      divisionId: division.id,
      name: brasilia ? "Brasília" : division.names.primary,
      identity: division.country === "BR"
        ? overtureDivisionIdentity(division)
        : { wikidataIds: [], osmRelationIds: [] },
      aliases: [
        ...new Set([
          division.names.primary,
          ...Object.values(division.names.common ?? {}),
          ...(division.names.rules ?? []).map((rule) => rule.value),
        ]),
      ],
      country: { divisionId: ancestor.id, name: ancestor.names.primary, code: ancestor.country },
      subdivision: subdivision === null ? null : {
        divisionId: subdivision.id,
        name: subdivision.names.primary,
        code: subdivision.region,
      },
    });
  }
  return references;
}
