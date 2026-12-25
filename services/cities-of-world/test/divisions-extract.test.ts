import { expect, it } from "vitest";
import {
  collectOvertureCityReferences,
  type OvertureDivisionRow,
  parseDivisionsExtract,
  readOvertureLandArea,
} from "../src/infrastructure/overture/divisions-extract.ts";

const country = {
  id: "country-br",
  subtype: "country",
  country: "BR",
  region: null,
  parent_division_id: null,
  names: { primary: "Brasil" },
};

function division(row: Record<string, unknown>): OvertureDivisionRow
{
  const [parsed] = parseDivisionsExtract([{
    names: { primary: "Name" },
    parent_division_id: "country-br",
    ...row,
  }]);
  if (parsed === undefined) throw new Error("No division");
  return parsed;
}

async function* oneBatch(rows: readonly OvertureDivisionRow[])
{
  await Promise.resolve();
  yield rows;
}

it("loads Brasília as a city, from the Federal District's region, with its own name and state", async () =>
{
  const federalDistrict = division({
    id: "df",
    subtype: "region",
    country: "BR",
    region: "BR-DF",
    names: { primary: "Distrito Federal", common: { pt: "Distrito Federal" } },
  });
  const goias = division({
    id: "go",
    subtype: "region",
    country: "BR",
    region: "BR-GO",
    names: { primary: "Goiás" },
  });
  const goiania = division({
    id: "goiania",
    subtype: "locality",
    country: "BR",
    region: "BR-GO",
    parent_division_id: "go",
    names: { primary: "Goiânia" },
  });
  const references = await collectOvertureCityReferences(
    oneBatch([division(country), federalDistrict, goias, goiania]),
  );
  expect(references.map((city) => city.name).sort()).toEqual(["Brasília", "Goiânia"]);
  const brasilia = references.find((city) => city.name === "Brasília");
  expect(brasilia).toMatchObject({
    divisionId: "df",
    country: { code: "BR" },
    subdivision: { divisionId: "df", code: "BR-DF" },
  });
  // A state is not a city: Goiás, which is also a region, is not loaded as one.
  expect(references.some((city) => city.divisionId === "go")).toBe(false);
});

it("reads the land area of Brasília and of a locality, and no other region or any water", () =>
{
  const area = new Uint8Array([1]);
  expect(readOvertureLandArea({ division_id: "df", is_land: true, subtype: "region", region: "BR-DF" }, area))
    .toEqual({ divisionId: "df", wkb: null });
  expect(readOvertureLandArea({ division_id: "go", is_land: true, subtype: "region", region: "BR-GO" }, area))
    .toBeNull();
  expect(
    readOvertureLandArea({ division_id: "sea", is_land: false, subtype: "region", region: "BR-DF" }, area),
  )
    .toBeNull();
  expect(
    readOvertureLandArea({ division_id: "city", is_land: true, subtype: "locality", region: "BR-GO" }, area),
  )
    .toEqual({ divisionId: "city", wkb: null });
});
