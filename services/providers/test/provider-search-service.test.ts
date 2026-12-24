import { expect, it, vi } from "vitest";
import {
  ProviderSearch,
  type ProviderSearchDependencies,
  type ProviderSearchRequest,
} from "../src/application/providers/provider-search.ts";
import type { CityRegion, ICities } from "../src/domain/repositories/cities/i-cities.ts";
import type { IProviderHistoryRepository } from "../src/domain/repositories/provider/i-provider-history-repository.ts";
import { providerSearchResultFixture } from "./support/provider-search-result-fixture.ts";

const cityId = "0199d000-0000-7000-8000-000000000011";
const neighborhoodId = "0199d000-0000-7000-8000-000000000012";
const neighborId = "0199d000-0000-7000-8000-000000000013";
const closedProviderId = "019b1000-0000-7000-8000-0000000000aa";

function region(id: string, name: string, kind: CityRegion["kind"]): CityRegion
{
  return { id, name, kind, municipalityCode: null, countryCode: "BR", deleted: false, boundaryDigest: null };
}

function fixture(regions: readonly CityRegion[])
{
  const catalog = { ...providerSearchResultFixture(), status: "COMPLETE" as const, reason: null };
  const search = vi.fn<ProviderSearchDependencies["providers"]["search"]>().mockResolvedValue(catalog);
  const filterProviderDiscovery: ProviderSearchDependencies["providers"]["filterProviderDiscovery"] = (
    candidates,
  ) => Promise.resolve([...candidates]);
  const readRegions = vi.fn<ICities["readRegions"]>().mockResolvedValue(regions);
  const history: IProviderHistoryRepository = {
    record: vi.fn(),
    erasePerson: vi.fn(),
    setPreference: vi.fn(),
    preferences: vi.fn().mockResolvedValue({ preferredProviderIds: [], avoidedProviderIds: [] }),
    read: vi.fn().mockResolvedValue({
      contributions: new Map(),
      anonymous: new Map(),
      closedProviderIds: [closedProviderId],
      refusedProviderIds: [],
    }),
  };
  const info = vi.fn();
  const webRead = vi.fn<ProviderSearchDependencies["web"]["read"]>().mockResolvedValue({
    status: "COMPLETE",
    candidates: [{
      title: "Lima",
      url: "https://lima.example/",
      site: "lima.example",
      phones: ["+5545999991234"],
      excerpt: "Encanador",
    }],
    phonesCut: 4,
  });
  const placesSearch = vi.fn<ProviderSearchDependencies["live"]["places"]["search"]>().mockResolvedValue({
    status: "COMPLETE",
    observedAt: Date.now(),
    candidates: [],
    discardedOutsideCity: 0,
  });
  const dependencies: ProviderSearchDependencies = {
    providers: { search, filterProviderDiscovery },
    cities: { readRegions, readBoundaries: vi.fn(), classifyPoints: vi.fn() },
    history,
    live: { places: { search: placesSearch }, writer: { write: vi.fn() } },
    web: { read: webRead },
    webCandidates: {
      keep: (_scope, candidates) => Promise.resolve(candidates.map((_, index) => `id-${String(index)}`)),
      take: () => Promise.resolve(null),
    },
    logger: { info },
  };
  const request: ProviderSearchRequest = {
    operationId: "op-1",
    criteria: {
      terms: ["encanador"],
      excludedTerms: [],
      excludedNames: [],
      preferredNames: [],
      coverage: "POSSIBLE",
    },
    place: { cityRegionId: cityId },
    limits: { results: 10, bytes: 32768 },
    audience: {
      scope: { applicationId: "app", tenantId: "tenant" },
      requester: { kind: "PERSON", id: "person-1" },
      groupId: null,
      caseReference: "case-1",
    },
    deadline: Date.now() + 5000,
  };
  return {
    service: new ProviderSearch(dependencies),
    request,
    search,
    readRegions,
    webRead,
    info,
    placesSearch,
  };
}

it("reads the cities in one call, searches with the audience's signals and returns the web pages with the result", async () =>
{
  const { service, request, search, readRegions, webRead } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
    region(neighborhoodId, "Centro", "NEIGHBORHOOD"),
    region(neighborId, "Santa Terezinha", "CITY"),
  ]);
  const outcome = await service.execute({
    ...request,
    place: {
      cityRegionId: cityId,
      neighborhoodRegionId: neighborhoodId,
      neighboringCityRegionIds: [neighborId],
    },
  });
  expect(readRegions).toHaveBeenCalledExactlyOnceWith([cityId, neighborhoodId, neighborId]);
  const [, location, , , signals] = search.mock.calls[0] ?? [];
  expect(location).toEqual({
    regionId: neighborhoodId,
    cityRegionId: cityId,
    neighborhood: "Centro",
    city: "Foz do Iguaçu",
    neighboringCities: [{ regionId: neighborId, city: "Santa Terezinha" }],
    countryCode: "BR",
  });
  expect(signals?.avoidedProviderIds).toEqual([closedProviderId]);
  expect(webRead).toHaveBeenCalledWith(
    expect.objectContaining({ query: "encanador Foz do Iguaçu", countryCode: "BR" }),
  );
  expect(outcome.webCandidates).toEqual([{
    id: "id-0",
    title: "Lima",
    url: "https://lima.example/",
    site: "lima.example",
    phone: "+5545999991234",
    excerpt: "Encanador",
  }]);
  expect(outcome.result.sources).toEqual([
    { source: "CATALOG", status: "COMPLETE" },
    { source: "GOOGLE_PLACES", status: "COMPLETE" },
    { source: "WEB_SEARCH", status: "COMPLETE" },
  ]);
});

it("asks for the location when cities does not know the city as a live city", async () =>
{
  const { service, request, search, webRead } = fixture([]);
  const outcome = await service.execute(request);
  expect(outcome.result).toMatchObject({
    status: "CLARIFICATION_REQUIRED",
    reason: "LOCATION_UNKNOWN",
    hits: [],
  });
  expect(search).not.toHaveBeenCalled();
  expect(webRead).not.toHaveBeenCalled();
});

it("returns the compact model output and logs its size", async () =>
{
  const { service, request, info } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  const output = await service.search(request);
  expect(output.webCandidates).toHaveLength(1);
  expect(info).toHaveBeenCalledExactlyOnceWith("Provider search result", {
    operationId: "op-1",
    hits: output.hits.length,
    characters: JSON.stringify(output).length,
    phonesCut: 4,
  });
  // The compact hit carries no contact value.
  expect(JSON.stringify(output.hits)).not.toMatch(/\+55\d{8,}/u);
});
