import { createHash } from "node:crypto";
import { z } from "zod";
import {
  OvertureBridgeInputsSchema,
  type OvertureIbgeBridge,
} from "../../application/overture/overture-divisions-contract.ts";
import { readIbgeMunicipalities } from "../ibge/ibge-municipalities.ts";
import type { OvertureSourceCity } from "./divisions-extract.ts";

/** Who is reading: the agent's name and the page that explains it. */
const readerUserAgent = "JarvixAgent/1.0 (+https://agentjarvix.com/agent)";

const municipalityCode = z.string().regex(/^\d{7}$/u);
const wikidataId = z.string().regex(/^Q[1-9]\d*$/u);
const relationId = z.string().regex(/^[1-9]\d*$/u);
const WikidataBinding = z.object({
  item: z.object({
    value: z.string().regex(/^https?:\/\/www\.wikidata\.org\/entity\/Q[1-9]\d*$/u),
  }),
  code: z.object({ value: municipalityCode }),
  relation: z.object({ value: relationId }).optional(),
});
const WikidataRows = z.object({ results: z.object({ bindings: z.array(z.unknown()) }) });
const OsmElement = z.object({
  type: z.literal("relation"),
  id: z.int().positive(),
  tags: z.object({ "IBGE:GEOCODIGO": z.string() }),
});
const OsmRows = z.object({ remark: z.never().optional(), elements: z.array(z.unknown()) });
/** Past this share of rows a source cannot be read, the query or its format changed; a stray bad row is not that. */
const maximumDroppedShare = 0.01;

export type BridgeSource = "wikidata" | "osm";
/** Told how many rows of a source were dropped for their shape, never which. */
export type ReportDroppedRows = (source: BridgeSource, dropped: number, total: number) => void;

function keepValidRows<Row>(
  source: BridgeSource,
  rows: readonly unknown[],
  schema: z.ZodType<Row>,
  report: ReportDroppedRows,
): Row[]
{
  const kept: Row[] = [];
  for (const row of rows)
  {
    const parsed = schema.safeParse(row);
    if (parsed.success) kept.push(parsed.data);
  }
  const dropped = rows.length - kept.length;
  if (kept.length === 0) throw new Error(`Municipality bridge has no usable ${source} rows`);
  if (dropped > rows.length * maximumDroppedShare)
  {
    throw new Error(
      `Municipality bridge dropped ${String(dropped)} of ${String(rows.length)} ${source} rows`,
    );
  }
  if (dropped > 0) report(source, dropped, rows.length);
  return kept;
}

const wikidataQuery =
  "SELECT ?item ?code ?relation WHERE { ?item wdt:P1585 ?code. OPTIONAL { ?item wdt:P402 ?relation. } }";
const osmQuery = "[out:json][timeout:45];relation[\"IBGE:GEOCODIGO\"];out tags;";

export async function captureOvertureIbgeBridge(
  signal: AbortSignal,
  fetchRequest: typeof fetch = fetch,
  report: ReportDroppedRows = () =>
  {},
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
        headers: { accept, "user-agent": readerUserAgent },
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
  verifiedMunicipalityCodes(snapshot, report);
  return snapshot;
}

export function verifiedMunicipalityCodes(
  snapshot: OvertureIbgeBridge,
  report: ReportDroppedRows = () =>
  {},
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
  const bindings = keepValidRows(
    "wikidata",
    WikidataRows.parse(JSON.parse(inputs.wikidata)).results.bindings,
    WikidataBinding,
    report,
  );
  for (const binding of bindings)
  {
    add(wikidataCodes, wikidataId.parse(binding.item.value.split("/").at(-1)), binding.code.value);
    if (binding.relation !== undefined) add(relationCodes, binding.relation.value, binding.code.value);
  }
  const elements = keepValidRows("osm", OsmRows.parse(JSON.parse(inputs.osm)).elements, OsmElement, report);
  for (const relation of elements)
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
