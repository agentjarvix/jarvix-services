import { expect, it, vi } from "vitest";
import {
  type GooglePlacesProviderRequest,
  GooglePlacesProviderSearch,
} from "../src/application/providers/google-places-provider-search.ts";
import type { CityBoundary, ICities } from "../src/domain/repositories/cities/i-cities.ts";
import type { IGooglePlacesQuota } from "../src/domain/repositories/provider/i-search-quota.ts";
import { GooglePlacesClient } from "../src/infrastructure/google-places/google-places-client.ts";

const cityRegionId = "0199d000-0000-7000-8000-000000000011";
const boundary: CityBoundary = {
  regionId: cityRegionId,
  wkb: new Uint8Array(),
  revision: {
    divisionId: "fixture-division",
    release: "2026-11-01.0",
    boundaryDigest: "b".repeat(64),
  },
  bbox: [-55, -26, -54, -25],
};
const phone = "+55 45 99999-0000";
const inside = { latitude: -25.5, longitude: -54.5 };
const outside = { latitude: -25.8, longitude: -54.8 };

function fixture()
{
  const reserve = vi.fn<IGooglePlacesQuota["reserve"]>().mockResolvedValue("RESERVED");
  const classifyPoints = vi.fn<ICities["classifyPoints"]>((requests) =>
    Promise.resolve(requests.map(({ regionId, points }) => ({
      regionId,
      inside: points.map(([longitude, latitude]) =>
        longitude === inside.longitude && latitude === inside.latitude
      ),
    })))
  );
  const readBoundaries = vi.fn<ICities["readBoundaries"]>().mockResolvedValue([boundary]);
  const cities: ICities = {
    readRegions: vi.fn(),
    readBoundaries,
    classifyPoints,
    readNeighboringCities: vi.fn(),
  };
  const fetchRequest = vi.fn<typeof fetch>();
  const source = new GooglePlacesProviderSearch(
    new GooglePlacesClient("fixture", fetchRequest),
    { reserve },
    cities,
    1000,
  );
  const request: GooglePlacesProviderRequest = {
    operationId: "case:read:4",
    serviceQuery: "encanador",
    location: {
      regionId: "0199d000-0000-7000-8000-000000000012",
      cityRegionId,
      city: "Foz do Iguaçu",
      neighborhood: "Centro",
    },
    deadline: Date.now() + 5000,
  };
  return { source, request, reserve, classifyPoints, readBoundaries, fetchRequest };
}

it("uses the parent city and retains only usable in-city or location-unconfirmed places", async () =>
{
  const { source, request, reserve, classifyPoints, readBoundaries, fetchRequest } = fixture();
  fetchRequest.mockResolvedValue(Response.json({
    places: [
      { id: "inside", displayName: { text: "Inside" }, internationalPhoneNumber: phone, location: inside },
      { id: "outside", internationalPhoneNumber: phone, location: outside },
      { id: "no-point", displayName: { text: "No point" }, internationalPhoneNumber: phone },
      { id: "no-name", internationalPhoneNumber: phone },
      { id: "no-phone", location: inside },
      {
        id: "closed",
        internationalPhoneNumber: phone,
        businessStatus: "CLOSED_PERMANENTLY",
        location: inside,
      },
    ],
  }));
  await expect(source.search(request)).resolves.toMatchObject({
    status: "COMPLETE",
    candidates: [
      { place: { id: "inside" }, phone: "+5545999990000", location: "WITHIN_CITY" },
      { place: { id: "no-point" }, location: "UNCONFIRMED" },
    ],
    discardedOutsideCity: 1,
  });
  expect(readBoundaries).toHaveBeenCalledExactlyOnceWith([cityRegionId]);
  expect(reserve).toHaveBeenCalledExactlyOnceWith(1000, expect.any(Number));
  expect(classifyPoints).toHaveBeenCalledExactlyOnceWith([{
    regionId: cityRegionId,
    revision: boundary.revision,
    points: [
      [inside.longitude, inside.latitude],
      [outside.longitude, outside.latitude],
      [inside.longitude, inside.latitude],
      [inside.longitude, inside.latitude],
    ],
  }]);
  const requestBody = fetchRequest.mock.calls[0]?.[1]?.body;
  if (typeof requestBody !== "string") throw new Error("Expected a Google Text Search request body");
  const query: unknown = JSON.parse(requestBody);
  expect(query).toMatchObject({
    locationRestriction: {
      rectangle: { low: { longitude: -55, latitude: -26 }, high: { longitude: -54, latitude: -25 } },
    },
  });
  expect(fetchRequest).toHaveBeenCalledTimes(1);
});

it("distinguishes a discarded result from an empty search", async () =>
{
  const { source, request, fetchRequest } = fixture();
  fetchRequest.mockResolvedValue(Response.json({
    places: [{ id: "outside", internationalPhoneNumber: phone, location: outside }],
  }));
  await expect(source.search(request)).resolves.toMatchObject({
    status: "OUTSIDE_CITY",
    candidates: [],
    discardedOutsideCity: 1,
  });
});

it("checks the boundary before spending quota and makes no network request on failure or replay", async () =>
{
  const { source, request, reserve, readBoundaries, fetchRequest } = fixture();
  readBoundaries.mockResolvedValueOnce([]).mockResolvedValueOnce([{
    ...boundary,
    bbox: [-54, -25, -55, -26],
  }]);
  await expect(source.search(request)).resolves.toEqual({ status: "BOUNDARY_UNAVAILABLE" });
  await expect(source.search(request)).resolves.toEqual({ status: "BOUNDARY_UNAVAILABLE" });
  expect(reserve).not.toHaveBeenCalled();
  reserve.mockResolvedValueOnce("EXHAUSTED").mockRejectedValueOnce(new Error("Quota unavailable"));
  await expect(source.search(request)).resolves.toEqual({ status: "QUOTA_EXHAUSTED" });
  await expect(source.search(request)).resolves.toEqual({ status: "SOURCE_UNAVAILABLE" });
  expect(fetchRequest).not.toHaveBeenCalled();
});

it("reports an unavailable boundary when the city revision changes after the search", async () =>
{
  const { source, request, classifyPoints, fetchRequest } = fixture();
  fetchRequest.mockResolvedValue(Response.json({
    places: [{ id: "inside", internationalPhoneNumber: phone, location: inside }],
  }));
  classifyPoints.mockResolvedValue([{ regionId: cityRegionId, inside: null }]);

  await expect(source.search(request)).resolves.toEqual({ status: "BOUNDARY_UNAVAILABLE" });
  expect(classifyPoints).toHaveBeenCalledExactlyOnceWith([{
    regionId: cityRegionId,
    revision: boundary.revision,
    points: [[inside.longitude, inside.latitude]],
  }]);
});

it("settles on the deadline when loading the city boundary stalls", async () =>
{
  vi.useFakeTimers();
  try
  {
    const { source, request, reserve, readBoundaries, fetchRequest } = fixture();
    readBoundaries.mockImplementation(() =>
      new Promise(() =>
      {})
    );
    const result = source.search({ ...request, deadline: Date.now() + 50 });
    await vi.advanceTimersByTimeAsync(51);
    await expect(result).resolves.toEqual({ status: "TIMEOUT" });
    expect(reserve).not.toHaveBeenCalled();
    expect(fetchRequest).not.toHaveBeenCalled();
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("keeps a place inside a neighboring city the person agreed to, and only then (C-087)", async () =>
{
  const neighborRegionId = "0199d000-0000-7000-8000-000000000021";
  const unboundedNeighborRegionId = "0199d000-0000-7000-8000-000000000022";
  const inNeighbor = { latitude: -25.6, longitude: -54.6 };
  const neighborBoundary: CityBoundary = {
    regionId: neighborRegionId,
    wkb: new Uint8Array(),
    revision: { divisionId: "fixture-neighbor", release: "2026-11-01.0", boundaryDigest: "c".repeat(64) },
    bbox: [-55, -26, -54, -25],
  };
  const places = Response.json({
    places: [
      { id: "inside", displayName: { text: "Inside" }, internationalPhoneNumber: phone, location: inside },
      {
        id: "neighbor",
        displayName: { text: "Neighbor" },
        internationalPhoneNumber: phone,
        location: inNeighbor,
      },
      { id: "outside", displayName: { text: "Outside" }, internationalPhoneNumber: phone, location: outside },
    ],
  });
  const { source, request, classifyPoints, readBoundaries, fetchRequest } = fixture();
  classifyPoints.mockImplementation((requests) =>
    Promise.resolve(requests.map(({ regionId, points }) =>
    {
      const within = regionId === neighborRegionId ? inNeighbor : inside;
      return {
        regionId,
        inside: points.map(([longitude, latitude]) =>
          longitude === within.longitude && latitude === within.latitude
        ),
      };
    }))
  );
  readBoundaries.mockImplementation((regionIds) =>
    Promise.resolve([boundary, neighborBoundary].filter(({ regionId }) => regionIds.includes(regionId)))
  );
  fetchRequest.mockResolvedValueOnce(places.clone()).mockResolvedValueOnce(places.clone());
  // Without an agreement, a place in the neighbor is outside the city.
  await expect(source.search(request)).resolves.toMatchObject({
    status: "COMPLETE",
    candidates: [{ place: { id: "inside" }, location: "WITHIN_CITY" }],
    discardedOutsideCity: 2,
  });
  expect(classifyPoints.mock.calls[0]?.[0].map(({ regionId }) => regionId)).toEqual([cityRegionId]);
  classifyPoints.mockClear();
  readBoundaries.mockClear();
  // Agreed: the neighbor's place is kept; a neighbor with no known boundary keeps nothing, and a place outside the
  // origin and every neighbor is still discarded.
  await expect(source.search({
    ...request,
    location: {
      ...request.location,
      neighboringCities: [
        { regionId: neighborRegionId, city: "Santa Terezinha de Itaipu" },
        { regionId: unboundedNeighborRegionId, city: "Itaipulândia" },
      ],
    },
  })).resolves.toMatchObject({
    status: "COMPLETE",
    candidates: [
      { place: { id: "inside" }, location: "WITHIN_CITY" },
      { place: { id: "neighbor" }, location: "WITHIN_CITY" },
    ],
    discardedOutsideCity: 1,
  });
  // One read for the city and both neighbors, one classification for the city and the neighbor that has a boundary.
  expect(readBoundaries.mock.calls).toEqual([[[cityRegionId, neighborRegionId, unboundedNeighborRegionId]]]);
  expect(classifyPoints).toHaveBeenCalledOnce();
  expect(classifyPoints.mock.calls[0]?.[0].map(({ regionId }) => regionId)).toEqual([
    cityRegionId,
    neighborRegionId,
  ]);
  // The query still names and bounds the origin city.
  const requestBody = fetchRequest.mock.calls[1]?.[1]?.body;
  if (typeof requestBody !== "string") throw new Error("Expected a Google Text Search request body");
  expect(requestBody).toContain("Foz do Iguaçu");
  expect(requestBody).not.toContain("Santa Terezinha");
});
