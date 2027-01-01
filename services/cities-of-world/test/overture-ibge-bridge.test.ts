import { expect, it, vi } from "vitest";
import type { OvertureSourceCity } from "../src/infrastructure/overture/divisions-extract.ts";
import {
  captureOvertureIbgeBridge,
  type ReportDroppedRows,
  verifiedMunicipalityCodes,
} from "../src/infrastructure/overture/overture-ibge-bridge.ts";

const goodRows = 200;
const code = (index: number): string => String(4100000 + index);
const binding = (index: number, value = code(index)): unknown => ({
  item: { value: `http://www.wikidata.org/entity/Q${String(1000 + index)}` },
  code: { value },
});
const element = (index: number, tags: unknown = { "IBGE:GEOCODIGO": code(index) }): unknown => ({
  type: "relation",
  id: 100 + index,
  tags,
});
const goodBindings = Array.from({ length: goodRows }, (_row, index) => binding(index));
const goodElements = Array.from({ length: goodRows }, (_row, index) => element(index));

function fetchOf(bindings: readonly unknown[], elements: readonly unknown[]): typeof fetch
{
  return (input) =>
  {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "query-next.wikidata.org")
    {
      return Promise.resolve(Response.json({ results: { bindings } }));
    }
    if (url.hostname === "overpass-api.de") return Promise.resolve(Response.json({ elements }));
    return Promise.resolve(Response.json(
      Array.from({ length: goodRows }, (_row, index) => ({
        id: Number(code(index)),
        microrregiao: { mesorregiao: { UF: { sigla: "PR" } } },
        "regiao-imediata": null,
      })),
    ));
  };
}

function capture(
  bindings: readonly unknown[],
  elements: readonly unknown[],
  report: ReportDroppedRows = vi.fn(),
)
{
  return captureOvertureIbgeBridge(new AbortController().signal, fetchOf(bindings, elements), report);
}

it("keeps the other Wikidata rows when one has a code that is not seven digits, and reports only the count", async () =>
{
  const report = vi.fn<ReportDroppedRows>();
  const bridge = await capture([...goodBindings, binding(900, "41043")], goodElements, report);
  expect(report).toHaveBeenCalledExactlyOnceWith("wikidata", 1, goodRows + 1);
  const codes = verifiedMunicipalityCodes(bridge);
  const city: OvertureSourceCity = {
    divisionId: "fixture-division",
    name: "Fixture",
    country: { divisionId: "fixture-country", name: "Brazil", code: "BR" },
    subdivision: { divisionId: "fixture-state", name: "Parana", code: "BR-PR" },
    aliases: [],
    identity: { wikidataIds: ["Q1005"], osmRelationIds: [] },
  };
  expect(codes(city)).toEqual([code(5)]);
});

it("fails when more than one percent of the Wikidata rows are malformed", async () =>
{
  const bad = Array.from({ length: 3 }, (_row, index) => binding(900 + index, "41"));
  await expect(capture([...goodBindings, ...bad], goodElements)).rejects.toThrow(
    /dropped 3 of 203 wikidata rows/u,
  );
});

it("fails when no Wikidata row is usable", async () =>
{
  await expect(capture([binding(1, "41")], goodElements)).rejects.toThrow(/no usable wikidata rows/u);
});

it("keeps the other OpenStreetMap elements when one lacks the tag, and reports only the count", async () =>
{
  const report = vi.fn<ReportDroppedRows>();
  await capture(goodBindings, [...goodElements, element(901, { name: "no code" })], report);
  expect(report).toHaveBeenCalledExactlyOnceWith("osm", 1, goodRows + 1);
});

it("fails when more than one percent of the OpenStreetMap elements are malformed", async () =>
{
  const bad = Array.from({ length: 3 }, (_row, index) => element(900 + index, {}));
  await expect(capture(goodBindings, [...goodElements, ...bad])).rejects.toThrow(
    /dropped 3 of 203 osm rows/u,
  );
});

it("reports nothing when every row is valid", async () =>
{
  const report = vi.fn<ReportDroppedRows>();
  await capture(goodBindings, goodElements, report);
  expect(report).not.toHaveBeenCalled();
});

it("says who is reading to Wikidata, to OpenStreetMap and to IBGE", async () =>
{
  const answer = fetchOf(goodBindings, goodElements);
  const told = new Map<string, string | null>();
  await captureOvertureIbgeBridge(new AbortController().signal, (input, init) =>
  {
    const url = new URL(input instanceof Request ? input.url : input);
    told.set(url.hostname, new Headers(init?.headers).get("user-agent"));
    return answer(input, init);
  });
  const name = "JarvixAgent/1.0 (+https://agentjarvix.com/agent)";
  expect(told.get("query-next.wikidata.org")).toBe(name);
  expect(told.get("overpass-api.de")).toBe(name);
  expect(told.get("servicodados.ibge.gov.br")).toBe(name);
});
