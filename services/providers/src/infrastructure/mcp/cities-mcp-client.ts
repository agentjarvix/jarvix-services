import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import {
  type CityBoundary,
  CityBoundaryRevisionSchema,
  CityBoundsSchema,
  type CityPointsClassification,
  type CityPointsRequest,
  type CityRegion,
  type ICities,
} from "../../domain/repositories/cities/i-cities.ts";

/** For whom the loader calls cities-of-world: its own application and tenant, and the access it holds. */
export interface CitiesCallIdentity
{
  readonly applicationId: string;
  readonly tenantId: string;
  /** An access the cities service accepts; asked for on each call, so one that expires is renewed. */
  readonly accessToken: () => Promise<string>;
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

const ClassificationSchema = z.strictObject({
  regionId: z.string().min(1),
  inside: z.array(z.boolean()).nullable(),
});
const ClassificationsResultSchema = z.strictObject({ classifications: z.array(ClassificationSchema) });

/**
 * The one way providers asks cities-of-world, over the network: each method is one call to one tool with every id or
 * point at once. Each call is a stateless MCP call that names the loader's application and tenant.
 */
export class CitiesMcpClient implements ICities
{
  constructor(private readonly endpoint: URL, private readonly identity: CitiesCallIdentity)
  {}

  private async call<Result>(
    tool: string,
    arguments_: Record<string, unknown>,
    schema: z.ZodType<Result>,
  ): Promise<Result>
  {
    const client = new Client({ name: "jarvix-providers", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(this.endpoint, {
      requestInit: {
        headers: {
          authorization: `Bearer ${await this.identity.accessToken()}`,
          "x-envoy-application": encodeURIComponent(this.identity.applicationId),
          "x-envoy-tenant": encodeURIComponent(this.identity.tenantId),
        },
      },
    });
    await client.connect(transport);
    try
    {
      const result = await client.callTool({ name: tool, arguments: arguments_ });
      if (result.isError === true) throw new Error(`cities-of-world refused ${tool}`);
      return schema.parse(result.structuredContent);
    }
    finally
    {
      await client.close();
    }
  }

  async readRegions(ids: readonly string[]): Promise<readonly CityRegion[]>
  {
    if (ids.length === 0) return [];
    return (await this.call("read_regions", { ids }, RegionsResultSchema)).regions;
  }

  async readBoundaries(regionIds: readonly string[]): Promise<readonly CityBoundary[]>
  {
    if (regionIds.length === 0) return [];
    const { boundaries } = await this.call("read_boundaries", { regionIds }, BoundariesResultSchema);
    return boundaries.map((boundary) => ({
      ...boundary,
      wkb: Uint8Array.from(Buffer.from(boundary.wkb, "base64")),
    }));
  }

  async classifyPoints(requests: readonly CityPointsRequest[]): Promise<readonly CityPointsClassification[]>
  {
    if (requests.length === 0) return [];
    return (await this.call("classify_points", { requests }, ClassificationsResultSchema)).classifications;
  }
}
