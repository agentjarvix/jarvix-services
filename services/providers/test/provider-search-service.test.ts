import { expect, it, vi } from "vitest";
import {
  ProviderSearch,
  type ProviderSearchDependencies,
  type ProviderSearchRequest,
} from "../src/application/providers/provider-search.ts";
import { webRecordId } from "../src/application/providers/web-provider-write.ts";
import type { CityNeighbor, CityRegion, ICities } from "../src/domain/repositories/cities/i-cities.ts";
import type { ICityLoadRequests } from "../src/domain/repositories/provider/i-city-load-requests.ts";
import type { ILiveSearchShare } from "../src/domain/repositories/provider/i-live-search-share.ts";
import type { IProviderHistoryRepository } from "../src/domain/repositories/provider/i-provider-history-repository.ts";
import type {
  ProviderDiscoveryCandidate,
  ProviderSearchCriteria,
  ProviderSearchPreferences,
} from "../src/domain/repositories/provider/provider-operations.ts";
import { providerSearchResultFixture } from "./support/provider-search-result-fixture.ts";

const cityId = "0199d000-0000-7000-8000-000000000011";
const neighborhoodId = "0199d000-0000-7000-8000-000000000012";
const neighborId = "0199d000-0000-7000-8000-000000000013";
const closedProviderId = "019b1000-0000-7000-8000-0000000000aa";

interface FilterCall
{
  readonly candidates: readonly ProviderDiscoveryCandidate[];
  readonly criteria: ProviderSearchCriteria;
  readonly signals: ProviderSearchPreferences;
}

interface FilterOutcome
{
  mode: "ALL" | "NONE" | "FAIL";
}

function region(id: string, name: string, kind: CityRegion["kind"]): CityRegion
{
  return { id, name, kind, municipalityCode: null, countryCode: "BR", deleted: false, boundaryDigest: null };
}

function fixture(regions: readonly CityRegion[], neighbors: readonly CityNeighbor[] = [])
{
  const catalog = { ...providerSearchResultFixture(), status: "COMPLETE" as const, reason: null };
  const search = vi.fn<ProviderSearchDependencies["providers"]["search"]>().mockResolvedValue(catalog);
  const filterCalls: FilterCall[] = [];
  const filterOutcome: FilterOutcome = { mode: "ALL" };
  const filterProviderDiscovery: ProviderSearchDependencies["providers"]["filterProviderDiscovery"] = (
    candidates,
    criteria,
    _location,
    signals,
  ) =>
  {
    filterCalls.push({ candidates: [...candidates], criteria, signals });
    if (filterOutcome.mode === "FAIL") return Promise.reject(new Error("Elasticsearch is down"));
    return Promise.resolve(filterOutcome.mode === "NONE" ? [] : [...candidates]);
  };
  const write = vi.fn<ProviderSearchDependencies["live"]["writer"]["write"]>().mockImplementation(
    (requests) =>
    {
      const provider = catalog.hits[0]?.provider;
      if (provider === undefined) throw new Error("The fixture has no Provider");
      return Promise.resolve(requests.map(() => ({ provider })));
    },
  );
  const readRegions = vi.fn<ICities["readRegions"]>().mockResolvedValue(regions);
  const historyRead = vi.fn<IProviderHistoryRepository["read"]>().mockResolvedValue({
    contributions: new Map(),
    anonymous: new Map(),
    closedProviderIds: [closedProviderId],
    refusedProviderIds: [],
  });
  const readNeighboringCities = vi.fn<ICities["readNeighboringCities"]>().mockResolvedValue(neighbors);
  const history: IProviderHistoryRepository = {
    record: vi.fn(),
    erasePerson: vi.fn(),
    eraseGroup: vi.fn(),
    eraseAgent: vi.fn(),
    eraseTenant: vi.fn(),
    setPreference: vi.fn(),
    preferences: vi.fn().mockResolvedValue({ preferredProviderIds: [], avoidedProviderIds: [] }),
    read: historyRead,
  };
  const info = vi.fn();
  const warn = vi.fn();
  const requestCityLoad = vi.fn<ICityLoadRequests["request"]>().mockResolvedValue();
  const webRead = vi.fn<ProviderSearchDependencies["web"]["read"]>().mockResolvedValue({
    status: "COMPLETE",
    candidates: [{
      title: "Lima",
      url: "https://lima.example/",
      site: "lima.example",
      city: "Foz do Iguaçu",
      phones: ["+5520900000010"],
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
  const admit = vi.fn<ILiveSearchShare["admit"]>().mockResolvedValue("ADMITTED");
  const dependencies: ProviderSearchDependencies = {
    providers: { search, filterProviderDiscovery },
    cities: { readRegions, readBoundaries: vi.fn(), classifyPoints: vi.fn(), readNeighboringCities },
    cityLoads: { request: requestCityLoad },
    history,
    live: { places: { search: placesSearch }, writer: { write } },
    web: { read: webRead },
    liveShare: { admit },
    logger: { info, warn },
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
      scope: { platformId: "app", tenantId: "customer-a", agentId: "tenant" },
      requester: { kind: "PERSON", id: "person-1" },
      groupId: null,
    },
    deadline: Date.now() + 5000,
  };
  return {
    service: new ProviderSearch(dependencies),
    request,
    search,
    readRegions,
    readNeighboringCities,
    webRead,
    info,
    warn,
    requestCityLoad,
    placesSearch,
    admit,
    filterCalls,
    filterOutcome,
    write,
    catalog,
    historyRead,
  };
}

it("gives the history read the Groups the requester belongs to, for a personal Case", async () =>
{
  const { service, request, historyRead } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  await service.execute({
    ...request,
    audience: { ...request.audience, requesterGroupIds: ["group-a", "group-b"] },
  });
  expect(historyRead).toHaveBeenCalledWith(
    request.audience.scope,
    request.audience.requester,
    null,
    null,
    ["group-a", "group-b"],
  );
});

it("reads the city and the neighbors the code finds, searches with the audience's signals and tells the web the cities it covers", async () =>
{
  const { service, request, search, readRegions, readNeighboringCities, webRead } = fixture(
    [region(cityId, "Foz do Iguaçu", "CITY"), region(neighborhoodId, "Centro", "NEIGHBORHOOD")],
    [{ id: neighborId, name: "Santa Terezinha" }],
  );
  const outcome = await service.execute({
    ...request,
    place: {
      cityRegionId: cityId,
      neighborhoodRegionId: neighborhoodId,
      includeNeighboringCities: true,
    },
  });
  expect(readRegions).toHaveBeenCalledExactlyOnceWith([cityId, neighborhoodId]);
  expect(readNeighboringCities).toHaveBeenCalledExactlyOnceWith(cityId);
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
    expect.objectContaining({
      query: "encanador Foz do Iguaçu",
      cities: ["Foz do Iguaçu", "Santa Terezinha"],
      countryCode: "BR",
    }),
  );
  expect(outcome.result.sources).toEqual([
    { source: "CATALOG", status: "COMPLETE" },
    { source: "GOOGLE_PLACES", status: "COMPLETE" },
    { source: "WEB_SEARCH", status: "COMPLETE" },
  ]);
});

it("writes each web page that states the city as a Provider and tests it with the criteria Places candidates meet", async () =>
{
  const { service, request, write, filterCalls } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  const outcome = await service.execute({
    ...request,
    criteria: { ...request.criteria, excludedNames: ["Pedro"], coverage: "DECLARED" },
  });
  const [requests] = write.mock.calls[0] ?? [];
  const contribution = requests?.[0]?.contribution;
  expect(contribution?.names?.map(({ value }) => value)).toEqual(["Lima"]);
  expect(contribution?.contactCandidates?.map(({ value }) => value)).toEqual(["+5520900000010"]);
  expect(contribution?.links?.map(({ url }) => url)).toEqual(["https://lima.example/"]);
  expect(contribution?.descriptions?.map(({ value }) => value)).toEqual(["Encanador"]);
  expect(contribution?.locations?.map(({ city }) => city)).toEqual(["Foz do Iguaçu"]);
  const web = filterCalls.find(({ candidates }) => candidates.some(({ source }) => source === "WEB_SEARCH"));
  expect(web?.candidates).toMatchObject([{
    source: "WEB_SEARCH",
    sourceRecordId: webRecordId("https://lima.example/", "+5520900000010"),
  }]);
  expect(web?.criteria).toMatchObject({ excludedNames: ["Pedro"], coverage: "DECLARED" });
  expect(outcome.result.hits.flatMap((hit) => hit.evidence ?? [])).toContainEqual({
    source: "WEB_SEARCH",
    sourceUrl: "https://lima.example/",
    serviceDescription: "Encanador",
  });
});

it("leaves out a web page the criteria refuse: an excluded name, an avoided Provider, a missing coverage or another city", async () =>
{
  const { service, request, filterOutcome } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  filterOutcome.mode = "NONE";
  const { result } = await service.execute(request);
  expect(result.hits.flatMap((hit) => hit.evidence ?? []).some(({ source }) => source === "WEB_SEARCH")).toBe(
    false,
  );
  expect(result.sources).toContainEqual({ source: "WEB_SEARCH", status: "COMPLETE" });
});

it("gives the model the web Provider by reference and description, never by its telephone", async () =>
{
  const { service, request } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  const output = await service.search(request);
  const text = JSON.stringify(output);
  expect(text).toContain("Encanador");
  expect(text).not.toMatch(/99999-?1234/u);
  expect(text).not.toContain("lima.example");
  expect(output.hits.every((hit) => hit.contactReference.startsWith("provider:"))).toBe(true);
});

it("makes no hit of a page the writer refuses, and goes on without the web when the writer fails", async () =>
{
  const { service, request, write } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  write.mockResolvedValueOnce([{
    refusal: { reason: "NO_USABLE_PHONE", identifier: { system: "WEB_SEARCH", value: "x" } },
  }]);
  const refused = await service.execute(request);
  expect(refused.result.hits.flatMap((hit) => hit.evidence ?? [])).toEqual([]);
  write.mockRejectedValueOnce(new Error("writer down"));
  const failed = await service.execute(request);
  expect(failed.result.sources).toContainEqual({ source: "WEB_SEARCH", status: "UNAVAILABLE" });
  expect(failed.result.hits.length).toBeGreaterThan(0);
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
  expect(info).toHaveBeenCalledExactlyOnceWith("Provider search result", {
    operationId: "op-1",
    hits: output.hits.length,
    characters: JSON.stringify(output).length,
    phonesCut: 4,
  });
  // The compact hit carries no contact value.
  expect(JSON.stringify(output.hits)).not.toMatch(/\+55\d{8,}/u);
});

it("lists each source's status and goes on without one whose quota is exhausted or that is unavailable", async () =>
{
  const { service, request, placesSearch, webRead } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  placesSearch.mockResolvedValue({ status: "QUOTA_EXHAUSTED" });
  webRead.mockResolvedValue({ status: "UNAVAILABLE", candidates: [], phonesCut: 0 });
  const { result } = await service.execute(request);
  expect(result.sources).toEqual([
    { source: "CATALOG", status: "COMPLETE" },
    { source: "GOOGLE_PLACES", status: "QUOTA_EXHAUSTED" },
    { source: "WEB_SEARCH", status: "UNAVAILABLE" },
  ]);
  expect(result.hits.length).toBeGreaterThan(0);
});

it("starts every source at once, so a slow one holds none of the others back", async () =>
{
  const { service, request, placesSearch, webRead, search } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
  ]);
  let releasePlaces: () => void = () => undefined;
  placesSearch.mockReturnValue(
    new Promise((resolve) =>
    {
      releasePlaces = () =>
        resolve({ status: "COMPLETE", observedAt: Date.now(), candidates: [], discardedOutsideCity: 0 });
    }),
  );
  const running = service.execute(request);
  await vi.waitFor(() =>
  {
    expect(search).toHaveBeenCalledOnce();
    expect(webRead).toHaveBeenCalledOnce();
    expect(placesSearch).toHaveBeenCalledOnce();
  });
  releasePlaces();
  expect((await running).result.sources?.map(({ status }) => status)).toEqual([
    "COMPLETE",
    "COMPLETE",
    "COMPLETE",
  ]);
});

it("searches no source when the place is not a live city: a state, a deleted city or an unknown id", async () =>
{
  const unknown: readonly (CityRegion | undefined)[] = [
    region(cityId, "Paraná", "STATE"),
    { ...region(cityId, "Foz", "CITY"), deleted: true },
    undefined,
  ];
  for (const known of unknown)
  {
    const { service, request, search, webRead, placesSearch } = fixture(known === undefined ? [] : [known]);
    const { result } = await service.execute(request);
    expect(result).toMatchObject({ status: "CLARIFICATION_REQUIRED", reason: "LOCATION_UNKNOWN", hits: [] });
    expect(search).not.toHaveBeenCalled();
    expect(webRead).not.toHaveBeenCalled();
    expect(placesSearch).not.toHaveBeenCalled();
  }
});

it("leaves the city itself out of its neighbors", async () =>
{
  const { service, request, search } = fixture(
    [region(cityId, "Foz do Iguaçu", "CITY")],
    [{ id: cityId, name: "Foz do Iguaçu" }, { id: neighborId, name: "Santa Terezinha" }],
  );
  await service.execute({ ...request, place: { cityRegionId: cityId, includeNeighboringCities: true } });
  const [, location] = search.mock.calls[0] ?? [];
  expect(location?.neighboringCities).toEqual([{ regionId: neighborId, city: "Santa Terezinha" }]);
});

it("says a city with no known boundary has no neighbors, and reads none when they were not asked for", async () =>
{
  const none = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  await none.service.execute({
    ...none.request,
    place: { cityRegionId: cityId, includeNeighboringCities: true },
  });
  expect(none.search.mock.calls[0]?.[1]?.neighboringCities).toEqual([]);
  const notAsked = fixture(
    [region(cityId, "Foz do Iguaçu", "CITY")],
    [{ id: neighborId, name: "Santa Terezinha" }],
  );
  await notAsked.service.execute({ ...notAsked.request, place: { cityRegionId: cityId } });
  await notAsked.service.execute({
    ...notAsked.request,
    place: { cityRegionId: cityId, includeNeighboringCities: false },
  });
  expect(notAsked.readNeighboringCities).not.toHaveBeenCalled();
  expect(notAsked.search.mock.calls[0]?.[1]?.neighboringCities).toBeUndefined();
});

it("reads no neighbors for a city that is not known as a live city, and asks the person where", async () =>
{
  const { service, request, search, readNeighboringCities } = fixture([
    region(cityId, "Foz do Iguaçu", "STATE"),
  ]);
  const outcome = await service.execute({
    ...request,
    place: { cityRegionId: cityId, includeNeighboringCities: true },
  });
  expect(readNeighboringCities).not.toHaveBeenCalled();
  expect(search).not.toHaveBeenCalled();
  expect(outcome.result.status).toBe("CLARIFICATION_REQUIRED");
});

it("passes the criteria and the avoided Providers to the eligibility of the live sources", async () =>
{
  const { service, request, placesSearch, write, filterCalls, filterOutcome, catalog } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
  ]);
  const provider = catalog.hits[0]?.provider;
  if (provider === undefined) throw new Error("The fixture has no Provider");
  placesSearch.mockResolvedValue({
    status: "COMPLETE",
    observedAt: Date.now(),
    discardedOutsideCity: 0,
    candidates: [{
      place: { id: "place-1", displayName: { text: "Lima" }, internationalPhoneNumber: "+5520900000010" },
      phone: "+5520900000010",
      location: "WITHIN_CITY",
    }],
  });
  write.mockResolvedValue([{ provider }]);
  filterOutcome.mode = "NONE";
  const { result } = await service.execute({
    ...request,
    criteria: { ...request.criteria, excludedNames: ["Lima"] },
  });
  const call = filterCalls[0];
  expect(call?.candidates).toEqual([{ providerId: provider.providerId, source: "GOOGLE_PLACES", index: 0 }]);
  expect(call?.criteria.excludedNames).toEqual(["Lima"]);
  expect(call?.signals.avoidedProviderIds).toEqual([closedProviderId]);
  expect(result.sources?.find(({ source }) => source === "GOOGLE_PLACES")?.status).toBe("COMPLETE");
  // The candidate the eligibility check dropped is not offered.
  expect(result.hits.some((hit) => hit.evidence?.some((entry) => entry.source === "GOOGLE_PLACES"))).toBe(
    false,
  );
});

it("marks Places unavailable when the eligibility check fails, never as no result", async () =>
{
  const { service, request, placesSearch, write, filterOutcome, catalog } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
  ]);
  const provider = catalog.hits[0]?.provider;
  if (provider === undefined) throw new Error("The fixture has no Provider");
  placesSearch.mockResolvedValue({
    status: "COMPLETE",
    observedAt: Date.now(),
    discardedOutsideCity: 0,
    candidates: [{
      place: { id: "place-1", displayName: { text: "Lima" }, internationalPhoneNumber: "+5520900000010" },
      phone: "+5520900000010",
      location: "WITHIN_CITY",
    }],
  });
  write.mockResolvedValue([{ provider }]);
  filterOutcome.mode = "FAIL";
  const { result } = await service.execute(request);
  expect(result.sources?.find(({ source }) => source === "GOOGLE_PLACES")?.status).toBe("UNAVAILABLE");
});

it("goes on with Places and the web when the catalog fails, and says the catalog was unavailable (C-088)", async () =>
{
  const { service, request, search, placesSearch, write, filterOutcome, catalog, warn } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
  ]);
  const provider = catalog.hits[0]?.provider;
  if (provider === undefined) throw new Error("Provider unavailable");
  search.mockRejectedValue(new Error("shard failed"));
  placesSearch.mockResolvedValue({
    status: "COMPLETE",
    observedAt: Date.now(),
    discardedOutsideCity: 0,
    candidates: [{
      place: { id: "place-1", displayName: { text: "Lima" }, internationalPhoneNumber: "+5520900000010" },
      phone: "+5520900000010",
      location: "WITHIN_CITY",
    }],
  });
  write.mockResolvedValue([{ provider }]);
  filterOutcome.mode = "ALL";
  const { result } = await service.execute(request);
  expect(result.status).toBe("COMPLETE");
  expect(result.hits.map((hit) => hit.provider.providerId)).toEqual([provider.providerId]);
  expect(result.sources).toContainEqual({ source: "CATALOG", status: "UNAVAILABLE" });
  expect(warn).toHaveBeenCalledWith("Provider catalog was unavailable during Provider search", {
    operationId: request.operationId,
    cityRegionId: cityId,
  });
});

it("does not answer a half result as complete when the time is spent while the catalog fails", async () =>
{
  const { service, request, search } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  search.mockImplementation(() =>
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("catalog timed out")), 80))
  );
  await expect(service.execute({ ...request, deadline: Date.now() + 40 })).rejects.toThrow(
    "catalog timed out",
  );
});

it("fails the search, never an empty list, when the catalog fails and Places and the web found nobody, or the deadline is already spent", async () =>
{
  const failing = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  failing.search.mockRejectedValue(new Error("shard failed"));
  failing.placesSearch.mockResolvedValue({
    status: "COMPLETE",
    observedAt: Date.now(),
    discardedOutsideCity: 0,
    candidates: [],
  });
  failing.webRead.mockResolvedValue({ status: "COMPLETE", candidates: [], phonesCut: 0 });
  await expect(failing.service.execute(failing.request)).rejects.toThrow(
    "All Provider search sources are unavailable",
  );
  const spent = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  await expect(spent.service.execute({ ...spent.request, deadline: Date.now() - 1 })).rejects.toThrow(
    /deadline/u,
  );
  expect(spent.readRegions).not.toHaveBeenCalled();
});

it("marks Places unavailable when saving its places fails, never as no result", async () =>
{
  const { service, request, placesSearch, write } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  placesSearch.mockResolvedValue({
    status: "COMPLETE",
    observedAt: Date.now(),
    discardedOutsideCity: 0,
    candidates: [{
      place: { id: "place-1", displayName: { text: "Lima" }, internationalPhoneNumber: "+5520900000010" },
      phone: "+5520900000010",
      location: "WITHIN_CITY",
    }],
  });
  write.mockRejectedValue(new Error("writer is down"));
  const { result } = await service.execute(request);
  expect(result.sources?.find(({ source }) => source === "GOOGLE_PLACES")?.status).toBe("UNAVAILABLE");
  expect(result.hits.length).toBeGreaterThan(0);
});

it("searches the city when the neighborhood is not a live neighborhood cities knows", async () =>
{
  for (
    const neighborhood of [undefined, { ...region(neighborhoodId, "Centro", "NEIGHBORHOOD"), deleted: true }]
  )
  {
    const { service, request, search } = fixture([
      region(cityId, "Foz do Iguaçu", "CITY"),
      ...(neighborhood === undefined ? [] : [neighborhood]),
    ]);
    const { result } = await service.execute({
      ...request,
      place: { cityRegionId: cityId, neighborhoodRegionId: neighborhoodId },
    });
    expect(result.status).not.toBe("CLARIFICATION_REQUIRED");
    const [, location] = search.mock.calls[0] ?? [];
    expect(location).toEqual({ regionId: cityId, city: "Foz do Iguaçu", countryCode: "BR" });
  }
});

it("asks for the load of the city a search lands on, the parent city of a neighborhood, without waiting for it", async () =>
{
  const { service, request, requestCityLoad } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
    region(neighborhoodId, "Centro", "NEIGHBORHOOD"),
  ]);
  // A load that never answers does not hold the search.
  requestCityLoad.mockReturnValue(new Promise(() => undefined));
  await service.execute({
    ...request,
    place: { cityRegionId: cityId, neighborhoodRegionId: neighborhoodId },
  });
  expect(requestCityLoad).toHaveBeenCalledExactlyOnceWith(cityId);
});

it("asks for no load when the location is not a live city cities knows", async () =>
{
  const { service, request, requestCityLoad } = fixture([]);
  const outcome = await service.execute(request);
  expect(outcome.result.reason).toBe("LOCATION_UNKNOWN");
  expect(requestCityLoad).not.toHaveBeenCalled();
});

it("answers with what exists when the load request fails, and logs the ids only", async () =>
{
  const { service, request, requestCityLoad, warn } = fixture([region(cityId, "Foz do Iguaçu", "CITY")]);
  requestCityLoad.mockRejectedValue(new Error("permission denied for function request_city_load"));
  const outcome = await service.execute(request);
  expect(outcome.result.status).toBe("COMPLETE");
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
  expect(warn).toHaveBeenCalledWith("City load request was unavailable during Provider search", {
    operationId: "op-1",
    cityRegionId: cityId,
  });
});

it("asks for one place of the month for the customer, not for the agent, before it reads the live sources", async () =>
{
  const { service, request, admit, placesSearch, webRead } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
  ]);
  await service.execute(request);
  expect(admit).toHaveBeenCalledTimes(1);
  expect(admit).toHaveBeenCalledWith({ platformId: "app", tenantId: "customer-a" });
  expect(placesSearch).toHaveBeenCalledTimes(1);
  expect(webRead).toHaveBeenCalledTimes(1);
});

it("answers from the catalog alone, and says both live sources are spent, when the customer has no place left", async () =>
{
  const { service, request, admit, search, placesSearch, webRead, write } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
  ]);
  admit.mockResolvedValue("REFUSED");
  const { result } = await service.execute(request);
  expect(search).toHaveBeenCalledTimes(1);
  expect(placesSearch).not.toHaveBeenCalled();
  expect(webRead).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(result.sources).toEqual(
    expect.arrayContaining([
      { source: "GOOGLE_PLACES", status: "QUOTA_EXHAUSTED" },
      { source: "WEB_SEARCH", status: "QUOTA_EXHAUSTED" },
    ]),
  );
});

it("treats a count that cannot be read as a refusal, and says so in the log", async () =>
{
  const { service, request, admit, placesSearch, webRead, warn } = fixture([
    region(cityId, "Foz do Iguaçu", "CITY"),
  ]);
  admit.mockRejectedValue(new Error("database is down"));
  const { result } = await service.execute(request);
  expect(placesSearch).not.toHaveBeenCalled();
  expect(webRead).not.toHaveBeenCalled();
  expect(result.sources).toEqual(
    expect.arrayContaining([{ source: "WEB_SEARCH", status: "QUOTA_EXHAUSTED" }]),
  );
  expect(warn).toHaveBeenCalledWith(
    "The live search count was unavailable during Provider search",
    { operationId: "op-1", cityRegionId: cityId },
  );
});
