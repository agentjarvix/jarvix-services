import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { afterEach, expect, it } from "vitest";
import { Region } from "../src/domain/entities/catalog/region.ts";
import type {
  CityBoundaryView,
  CityPointsQuery,
  ICityBatches,
  RegionView,
} from "../src/domain/repositories/catalog/i-city-batches.ts";
import type {
  IRegionRepository,
  RegionCityQuery,
} from "../src/domain/repositories/catalog/i-region-repository.ts";
import {
  type CitiesMcpDependencies,
  createModelCitiesMcpServer,
  createPlatformCitiesMcpServer,
} from "../src/infrastructure/mcp/cities-mcp-server.ts";
import { maximumRegionIds } from "../src/infrastructure/mcp/city-batch-tools.ts";
import type { ToolResultSize } from "../src/infrastructure/mcp/tool-result-size.ts";

const city = "01900000-0000-7000-8000-000000000001";
const revision = { divisionId: "division", release: "2026-11-18.0", boundaryDigest: "a".repeat(64) };
const region: RegionView = {
  id: city,
  name: "City",
  kind: "CITY",
  municipalityCode: null,
  countryCode: "BR",
  deleted: false,
  boundaryDigest: revision.boundaryDigest,
};
const boundary: CityBoundaryView = {
  regionId: city,
  revision,
  bbox: [10, 30, 20, 40],
  wkb: Uint8Array.from([1, 2, 3, 255]),
};

const neighborId = "01900000-0000-7000-8000-000000000002";
const otherNeighborId = "01900000-0000-7000-8000-000000000003";
const parent = "01900000-0000-7000-8000-000000000010";
const neighborOne = new Region({
  id: neighborId,
  name: "Neighbor",
  kind: "CITY",
  parentId: parent,
  municipalityCode: null,
  createdAt: "2026-01-01T00:00:00Z",
});
const neighborTwo = new Region({
  id: otherNeighborId,
  name: "Next door",
  kind: "CITY",
  parentId: parent,
  municipalityCode: null,
  createdAt: "2026-01-01T00:00:00Z",
});

const asked: CityPointsQuery[][] = [];
const batches: ICityBatches = {
  readRegions: (ids) => Promise.resolve(ids.includes(city) ? [region] : []),
  readBoundaries: () => Promise.resolve([boundary]),
  classifyPoints: (queries) =>
  {
    asked.push([...queries]);
    return Promise.resolve(
      queries.map((query) => ({
        regionId: query.regionId,
        inside: query.points.map(([longitude]) => longitude < 15),
      })),
    );
  },
};
const searched: RegionCityQuery[] = [];
const neighborsAsked: string[] = [];
const regions: Pick<IRegionRepository, "searchCities" | "isCountryKnown" | "readNeighboringCities"> = {
  readNeighboringCities: (regionId) =>
  {
    neighborsAsked.push(regionId);
    return Promise.resolve(regionId === city ? [neighborOne, neighborTwo] : []);
  },
  isCountryKnown: (country) => Promise.resolve(country !== "Atlantis"),
  searchCities: (query) =>
  {
    searched.push(query);
    if (query.country === "Atlantis") return Promise.resolve([]);
    const candidates = Array.from({ length: query.city === "Springfield" ? 11 : 1 }, (_, index) => ({
      regionId: `01900000-0000-7000-8000-0000000001${String(index).padStart(2, "0")}`,
      name: query.city,
      subdivision: query.subdivision ?? null,
    }));
    return Promise.resolve(candidates);
  },
};
const sizes: ToolResultSize[] = [];
const tools: CitiesMcpDependencies = { batches, regions, log: (size) => sizes.push(size) };
const clients: Client[] = [];

async function connect(server: McpServer): Promise<Client>
{
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

afterEach(async () =>
{
  await Promise.all(clients.splice(0).map((client) => client.close()));
  sizes.length = 0;
  searched.length = 0;
  asked.length = 0;
  neighborsAsked.length = 0;
});

it("offers the batch reads and logs the size of each result", async () =>
{
  const client = await connect(createPlatformCitiesMcpServer(tools));
  expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
    "classify_points",
    "read_boundaries",
    "read_neighboring_cities",
    "read_regions",
  ]);
  const regions = await client.callTool({ name: "read_regions", arguments: { ids: [city] } });
  expect(regions.structuredContent).toEqual({ regions: [region] });
  const boundaries = await client.callTool({ name: "read_boundaries", arguments: { regionIds: [city] } });
  expect(boundaries.structuredContent).toEqual({
    boundaries: [{ regionId: city, revision, bbox: [10, 30, 20, 40], wkb: "AQID/w==" }],
  });
  const classified = await client.callTool({
    name: "classify_points",
    arguments: { requests: [{ regionId: city, revision, points: [[11, 31], [19, 31]] }] },
  });
  expect(classified.structuredContent).toEqual({
    classifications: [{ regionId: city, inside: [true, false] }],
  });
  expect(sizes.map((size) => size.tool)).toEqual(["read_regions", "read_boundaries", "classify_points"]);
  expect(sizes.every((size) => size.bytes > 0)).toBe(true);
});

it("refuses a call over the limits, a region id that is not a uuid v7 and a point off the globe", async () =>
{
  const client = await connect(createPlatformCitiesMcpServer(tools));
  const tooMany = Array.from({ length: maximumRegionIds + 1 }, () => city);
  expect((await client.callTool({ name: "read_regions", arguments: { ids: tooMany } })).isError).toBe(true);
  expect((await client.callTool({ name: "read_regions", arguments: { ids: ["not-an-id"] } })).isError).toBe(
    true,
  );
  expect(
    (await client.callTool({
      name: "classify_points",
      arguments: { requests: [{ regionId: city, revision, points: [[181, 0]] }] },
    })).isError,
  ).toBe(true);
  expect(asked).toEqual([]);
  expect(sizes).toEqual([]);
});

it("finds the cities a place name may mean, without the state or country the caller leaves null", async () =>
{
  const client = await connect(createModelCitiesMcpServer(tools));
  const one = await client.callTool({
    name: "find_city",
    arguments: { city: "Campinas", subdivision: "São Paulo", country: null },
  });
  expect(one.structuredContent).toEqual({
    cities: [{
      regionId: "01900000-0000-7000-8000-000000000100",
      name: "Campinas",
      subdivision: "São Paulo",
    }],
    choiceOptions: [{ id: "01900000-0000-7000-8000-000000000100", label: "Campinas (São Paulo)" }],
    narrowFirst: false,
  });
  expect(searched).toEqual([{ city: "Campinas", subdivision: "São Paulo" }]);
  const many = await client.callTool({ name: "find_city", arguments: { city: "Springfield" } });
  expect(many.structuredContent).toEqual({
    cities: Array.from({ length: 10 }, (_, index) => ({
      regionId: `01900000-0000-7000-8000-0000000001${String(index).padStart(2, "0")}`,
      name: "Springfield",
      subdivision: null,
    })),
    // Ten at most, as many as the cities, and only the name of a city whose state is not known.
    choiceOptions: Array.from({ length: 10 }, (_, index) => ({
      id: `01900000-0000-7000-8000-0000000001${String(index).padStart(2, "0")}`,
      label: "Springfield",
    })),
    narrowFirst: true,
  });
  const unknownCountry = await client.callTool({
    name: "find_city",
    arguments: { city: "Campinas", country: "Atlantis" },
  });
  // Nothing came and the country is not one the catalog knows: the answer says the country failed, not the city.
  expect(unknownCountry.structuredContent).toEqual({
    cities: [],
    choiceOptions: [],
    narrowFirst: false,
    countryNotRecognized: true,
  });
  expect(sizes.map((size) => size.tool)).toEqual(["find_city", "find_city", "find_city"]);
  expect((await client.callTool({ name: "find_city", arguments: { city: "   " } })).isError).toBe(true);
});

it("reads the neighboring cities of a city for the services, none for a city with no neighbors, and refuses what is not a city id", async () =>
{
  const client = await connect(createPlatformCitiesMcpServer(tools));
  const answer = await client.callTool({
    name: "read_neighboring_cities",
    arguments: { cityRegionId: city },
  });
  expect(answer.structuredContent).toEqual({
    cities: [{ id: neighborId, name: "Neighbor" }, { id: otherNeighborId, name: "Next door" }],
  });
  const none = await client.callTool({
    name: "read_neighboring_cities",
    arguments: { cityRegionId: "01900000-0000-7000-8000-0000000000ff" },
  });
  expect(none.structuredContent).toEqual({ cities: [] });
  expect(
    (await client.callTool({ name: "read_neighboring_cities", arguments: { cityRegionId: "not-an-id" } }))
      .isError,
  ).toBe(true);
  expect(neighborsAsked).toEqual([city, "01900000-0000-7000-8000-0000000000ff"]);
  expect(sizes.map((size) => size.tool)).toEqual(["read_neighboring_cities", "read_neighboring_cities"]);
});
