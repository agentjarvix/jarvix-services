import { expect, it } from "vitest";
import { neighboringCitiesQuestionApplies } from "../src/application/providers/neighboring-cities.ts";
import { providerSearchModelOutput } from "../src/application/providers/provider-model-output.ts";
import type { ProviderSearchResult } from "../src/domain/repositories/provider/provider-operations.ts";
import { providerSearchResultFixture } from "./support/provider-search-result-fixture.ts";

const complete: ProviderSearchResult = {
  ...providerSearchResultFixture(),
  status: "COMPLETE",
  reason: null,
  sources: [{ source: "CATALOG", status: "COMPLETE" }],
};

it("shows the model each hit by reference, name, matched and principal classifications, city, contacts and sources", () =>
{
  const output = providerSearchModelOutput({
    ...complete,
    sources: [
      { source: "CATALOG", status: "COMPLETE" },
      { source: "GOOGLE_PLACES", status: "QUOTA_EXHAUSTED" },
    ],
  });
  expect(output.sources).toEqual([
    { source: "CATALOG", status: "COMPLETE" },
    { source: "GOOGLE_PLACES", status: "QUOTA_EXHAUSTED" },
  ]);
  const [hit] = output.hits;
  expect(hit?.providerReference).toMatch(/^S\d{6}$/u);
  expect(hit?.name).toBe("Synthetic cooling Retail");
  // The first classification is the principal one and the matched one is index 0 here: one entry of sixty.
  expect(hit?.classifications).toHaveLength(1);
  // Each description is written once, however many hits share it.
  expect(Object.keys(output.classificationDescriptions)).toHaveLength(2);
  expect(hit?.contacts).toEqual([{ index: 0, kind: "PHONE", whatsapp: "UNVERIFIED" }]);
  expect(hit?.uncertainties).toContain("CAPABILITY_UNCONFIRMED");
  expect(output.neighboringCitiesQuestionApplies).toBe(true);
});

it("asks whether to broaden only after a complete local catalog search, and names the neighbors a broadened one covered", () =>
{
  expect(neighboringCitiesQuestionApplies(complete)).toBe(true);
  expect(neighboringCitiesQuestionApplies({ ...complete, status: "LIMITED" })).toBe(false);
  expect(neighboringCitiesQuestionApplies({
    ...complete,
    sources: [{ source: "CATALOG", status: "UNAVAILABLE" }],
  })).toBe(false);
  const city = "Foz do Iguaçu";
  const broadened = providerSearchModelOutput({
    ...complete,
    location: {
      regionId: "019b1000-0000-7000-8000-000000000001",
      city,
      neighboringCities: [{
        regionId: "019b1000-0000-7000-8000-000000000009",
        city: "Santa Terezinha de Itaipu",
      }],
    },
  });
  expect(broadened.neighboringCitiesQuestionApplies).toBe(false);
  expect(broadened.location?.neighboringCities).toEqual(["Santa Terezinha de Itaipu"]);
  // A city with no known boundary has no neighbors: the empty list tells the model it could not broaden.
  const none = providerSearchModelOutput({
    ...complete,
    location: { regionId: "019b1000-0000-7000-8000-000000000001", city, neighboringCities: [] },
  });
  expect(none.location?.neighboringCities).toEqual([]);
});
