import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it } from "vitest";
import type {
  CityBoundaryView,
  CityPointsQuery,
  ICityBatches,
  RegionView,
} from "../src/domain/repositories/catalog/i-city-batches.ts";
import { createCitiesMcpServer } from "../src/infrastructure/mcp/cities-mcp-server.ts";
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
const sizes: ToolResultSize[] = [];
const clients: Client[] = [];

async function connect(): Promise<Client>
{
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createCitiesMcpServer({ batches, log: (size) => sizes.push(size) }).connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

afterEach(async () =>
{
  await Promise.all(clients.splice(0).map((client) => client.close()));
  sizes.length = 0;
  asked.length = 0;
});

it("offers the three batch reads and logs the size of each result", async () =>
{
  const client = await connect();
  expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
    "classify_points",
    "read_boundaries",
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
  const client = await connect();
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
