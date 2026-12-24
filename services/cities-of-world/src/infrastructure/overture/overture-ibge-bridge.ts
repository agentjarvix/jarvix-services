import { createHash } from "node:crypto";
import { z } from "zod";
import {
  OvertureBridgeInputsSchema,
  type OvertureIbgeBridge,
} from "../../application/overture/overture-divisions-contract.ts";
import { readIbgeMunicipalities } from "../ibge/ibge-municipalities.ts";
import type { OvertureSourceCity } from "./divisions-extract.ts";

const municipalityCode = z.string().regex(/^\d{7}$/u);
const wikidataId = z.string().regex(/^Q[1-9]\d*$/u);
const relationId = z.string().regex(/^[1-9]\d*$/u);
const WikidataResults = z.object({
  results: z.object({
    bindings: z.array(z.object({
      item: z.object({
        value: z.string().regex(/^https?:\/\/www\.wikidata\.org\/entity\/Q[1-9]\d*$/u),
      }),
      code: z.object({ value: municipalityCode }),
      relation: z.object({ value: relationId }).optional(),
    })).nonempty(),
  }),
});
const OsmResults = z.object({
  remark: z.never().optional(),
  elements: z.array(z.object({
    type: z.literal("relation"),
    id: z.int().positive(),
    tags: z.object({ "IBGE:GEOCODIGO": z.string() }),
  })).nonempty(),
});
const wikidataQuery =
  "SELECT ?item ?code ?relation WHERE { ?item wdt:P1585 ?code. OPTIONAL { ?item wdt:P402 ?relation. } }";
const osmQuery = "[out:json][timeout:45];relation[\"IBGE:GEOCODIGO\"];out tags;";

export async function captureOvertureIbgeBridge(
  signal: AbortSignal,
  fetchRequest: typeof fetch = fetch,
): Promise<OvertureIbgeBridge>
{
  const wikidata = new URL("https://query-next.wikidata.org/sparql");
  wikidata.searchParams.set("query", wikidataQuery);
  const osm = new URL("https://overpass-api.de/api/interpreter");
  osm.searchParams.set("data", osmQuery);
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
  async function read(url: URL, accept: string): Promise<string>
  {
    try
    {
      const response = await fetchRequest(url, {
        headers: { accept, "user-agent": "Jarvix/1.0 (Overture municipality reference)" },
        signal: requestSignal,
      });
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
      return await response.text();
    }
    catch (error)
    {
      signal.throwIfAborted();
      throw new Error(`Municipality bridge request failed: ${url.hostname}`, { cause: error });
    }
  }
  const [wikidataBody, osmBody, municipalities] = await Promise.all([
    read(wikidata, "application/sparql-results+json"),
    read(osm, "*/*"),
    readIbgeMunicipalities(fetchRequest, requestSignal),
  ]);
  const inputs = OvertureBridgeInputsSchema.parse({
    wikidata: wikidataBody,
    osm: osmBody,
    ibge: municipalities,
  });
  const digest = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
  const snapshot = { ...inputs, digest };
  verifiedMunicipalityCodes(snapshot);
  return snapshot;
}

export function verifiedMunicipalityCodes(
  snapshot: OvertureIbgeBridge,
): (city: OvertureSourceCity) => readonly string[]
{
  const inputs = OvertureBridgeInputsSchema.parse(snapshot);
  if (createHash("sha256").update(JSON.stringify(inputs)).digest("hex") !== snapshot.digest)
  {
    throw new Error("Municipality bridge snapshot digest changed");
  }
  const states = new Map(inputs.ibge.map((entry) => [entry.code, entry.stateAbbreviation]));
  const wikidataCodes = new Map<string, Set<string>>();
  const relationCodes = new Map<string, Set<string>>();
  const osmCodes = new Map<string, Set<string>>();
  function add(map: Map<string, Set<string>>, key: string, code: string): void
  {
    const codes = map.get(key) ?? new Set<string>();
    codes.add(code);
    map.set(key, codes);
  }
  for (const binding of WikidataResults.parse(JSON.parse(inputs.wikidata)).results.bindings)
  {
    add(wikidataCodes, wikidataId.parse(binding.item.value.split("/").at(-1)), binding.code.value);
    if (binding.relation !== undefined) add(relationCodes, binding.relation.value, binding.code.value);
  }
  for (const relation of OsmResults.parse(JSON.parse(inputs.osm)).elements)
  {
    const code = municipalityCode.safeParse(relation.tags["IBGE:GEOCODIGO"]);
    if (code.success) add(osmCodes, String(relation.id), code.data);
  }
  return (city) =>
  {
    if (city.country.code !== "BR" || city.subdivision?.code === null || city.subdivision?.code === undefined)
    {
      return [];
    }
    const codes = new Set([
      ...city.identity.wikidataIds.flatMap((id) => [...(wikidataCodes.get(id) ?? [])]),
      ...city.identity.osmRelationIds.flatMap((id) => [...(relationCodes.get(id) ?? [])]),
    ]);
    if (codes.size === 0)
    {
      for (const id of city.identity.osmRelationIds)
      {
        for (const code of osmCodes.get(id) ?? []) codes.add(code);
      }
    }
    return [...codes].filter((code) => `BR-${states.get(code) ?? ""}` === city.subdivision?.code).sort();
  };
}
