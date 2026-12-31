import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  type CityBoundary,
  CityBoundaryRevisionSchema,
  CityBoundsSchema,
  type CityNeighbor,
  type CityPointsClassification,
  type CityPointsRequest,
  type CityRegion,
  type ICities,
} from "../../domain/repositories/cities/i-cities.ts";

/** For whom the loader calls cities-of-world: its own platform and agent, and the access it holds. */
export interface CitiesCallIdentity
{
  readonly platformId: string;
  /** The customer of the loader's own agent; the cities service reads nothing by it. */
  readonly tenantId: string;
  readonly agentId: string;
  /** An access the cities service accepts; asked for on each call, so one that expires is renewed. */
  readonly accessToken: () => Promise<string>;
}

/** What one call to cities-of-world may carry, as its tools declare. */
const maximumRegionIds = 500;
const maximumBoundaryIds = 50;
const maximumPointQueries = 50;
const maximumPointsPerQuery = 500;

interface PointsPart
{
  readonly requestIndex: number;
  readonly query: CityPointsRequest;
}

function chunks<Item>(items: readonly Item[], size: number): Item[][]
{
  const result: Item[][] = [];
  for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
  return result;
}

const RegionSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  kind: z.enum(["COUNTRY", "STATE", "CITY", "NEIGHBORHOOD"]),
  municipalityCode: z.string().nullable(),
  countryCode: z.string().nullable(),
  deleted: z.boolean(),
  boundaryDigest: z.string().nullable(),
});
const RegionsResultSchema = z.strictObject({ regions: z.array(RegionSchema) });

/** A boundary travels as JSON, so its well-known binary is base64 text. */
const BoundarySchema = z.strictObject({
  regionId: z.string().min(1),
  revision: CityBoundaryRevisionSchema,
  bbox: CityBoundsSchema,
  wkb: z.base64(),
});
const BoundariesResultSchema = z.strictObject({ boundaries: z.array(BoundarySchema) });

const NeighborsResultSchema = z.strictObject({
  cities: z.array(z.strictObject({ id: z.string().min(1), name: z.string() })),
});

const ClassificationSchema = z.strictObject({
  regionId: z.string().min(1),
  inside: z.array(z.boolean()).nullable(),
});
const ClassificationsResultSchema = z.strictObject({ classifications: z.array(ClassificationSchema) });

/**
 * The one way providers asks cities-of-world, over the network: each method is one call to one tool with every id or
 * point at once. Each call is a stateless MCP call that names the loader's platform and agent.
 */
export class CitiesMcpClient implements ICities
{
  private connected: Promise<Client> | undefined;

  constructor(private readonly endpoint: URL, private readonly identity: CitiesCallIdentity)
  {}

  /** The one connection, opened on first use. Each request asks for the access again, so a renewed one is sent. */
  private connect(): Promise<Client>
  {
    this.connected ??= (async () =>
    {
      const client = new Client(
        { name: "jarvix-providers", version: "0.1.0" },
        { versionNegotiation: { mode: "auto" } },
      );
      const transport = new StreamableHTTPClientTransport(this.endpoint, {
        requestInit: {
          headers: {
            "x-jarvix-platform": encodeURIComponent(this.identity.platformId),
            "x-jarvix-tenant": encodeURIComponent(this.identity.tenantId),
            "x-jarvix-agent": encodeURIComponent(this.identity.agentId),
          },
        },
        fetch: async (input, init) =>
        {
          const headers = new Headers(init?.headers);
          headers.set("authorization", `Bearer ${await this.identity.accessToken()}`);
          return fetch(input, { ...init, headers });
        },
      });
      await client.connect(transport);
      return client;
    })();
    return this.connected;
  }

  /** A failed connection or call drops the connection, so the next call opens a new one. */
  private async call<Result>(
    tool: string,
    arguments_: Record<string, unknown>,
    schema: z.ZodType<Result>,
  ): Promise<Result>
  {
    const connecting = this.connect();
    try
    {
      const client = await connecting;
      const result = await client.callTool({ name: tool, arguments: arguments_ });
      if (result.isError === true) throw new Error(`cities-of-world refused ${tool}`);
      return schema.parse(result.structuredContent);
    }
    catch (error)
    {
      if (this.connected === connecting)
      {
        this.connected = undefined;
        void connecting.then((client) => client.close(), () => undefined);
      }
      throw error;
    }
  }

  /** Closes the connection; the next call opens another. */
  async close(): Promise<void>
  {
    const connecting = this.connected;
    this.connected = undefined;
    if (connecting !== undefined) await (await connecting).close();
  }

  async readRegions(ids: readonly string[]): Promise<readonly CityRegion[]>
  {
    const results = await Promise.all(
      chunks(ids, maximumRegionIds).map((batch) =>
        this.call("read_regions", { ids: batch }, RegionsResultSchema)
      ),
    );
    return results.flatMap(({ regions }) => regions);
  }

  async readBoundaries(regionIds: readonly string[]): Promise<readonly CityBoundary[]>
  {
    const results = await Promise.all(
      chunks(regionIds, maximumBoundaryIds).map((batch) =>
        this.call("read_boundaries", { regionIds: batch }, BoundariesResultSchema)
      ),
    );
    return results.flatMap(({ boundaries }) =>
      boundaries.map((boundary) => ({
        ...boundary,
        wkb: Uint8Array.from(Buffer.from(boundary.wkb, "base64")),
      }))
    );
  }

  /**
   * A request with more points than one call carries is split into several, and its answers are joined in point
   * order; one revision that is no longer current makes the whole request null.
   */
  async classifyPoints(requests: readonly CityPointsRequest[]): Promise<readonly CityPointsClassification[]>
  {
    const parts: PointsPart[] = requests.flatMap((request, requestIndex) =>
      chunks(request.points, maximumPointsPerQuery).map((points) => ({
        requestIndex,
        query: { regionId: request.regionId, revision: request.revision, points },
      }))
    );
    const answers = await Promise.all(
      chunks(parts, maximumPointQueries).map(async (batch) =>
        (await this.call(
          "classify_points",
          { requests: batch.map(({ query }) => query) },
          ClassificationsResultSchema,
        )).classifications.map((classification, index) => ({ part: batch[index], classification }))
      ),
    );
    const inside: (boolean[] | null)[] = requests.map(() => []);
    for (const { part, classification } of answers.flat())
    {
      if (part === undefined)
      {
        throw new Error("cities-of-world answered more classifications than it was asked");
      }
      const joined = inside[part.requestIndex];
      if (joined === undefined || joined === null) continue;
      if (classification.inside === null) inside[part.requestIndex] = null;
      else joined.push(...classification.inside);
    }
    return requests.map((request, index) => ({ regionId: request.regionId, inside: inside[index] ?? null }));
  }

  async readNeighboringCities(cityRegionId: string): Promise<readonly CityNeighbor[]>
  {
    return (await this.call("read_neighboring_cities", { cityRegionId }, NeighborsResultSchema)).cities;
  }
}
