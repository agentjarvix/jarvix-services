import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RegionKindSchema } from "../../domain/entities/catalog/region.ts";
import type { ICityBatches } from "../../domain/repositories/catalog/i-city-batches.ts";
import {
  type IRegionRepository,
  RegionBoundaryRevisionSchema,
  RegionBoundsSchema,
  RegionPointSchema,
} from "../../domain/repositories/catalog/i-region-repository.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

/**
 * What one call may carry, from how the providers service asks: a search lists the regions of its hits, a city and
 * its neighbors are read and classified together, and a load classifies at most one write group of points.
 */
export const maximumRegionIds = 500;
export const maximumBoundaryIds = 50;
export const maximumPointQueries = 50;
export const maximumPointsPerQuery = 500;

const regionId = z.uuidv7();

const ReadRegionsInputSchema = z.strictObject({
  ids: z.array(regionId).max(maximumRegionIds).describe("The ids of the regions to read."),
});
const ReadRegionsOutputSchema = z.strictObject({
  regions: z.array(z.strictObject({
    id: regionId,
    name: z.string(),
    kind: RegionKindSchema,
    municipalityCode: z.string().nullable(),
    countryCode: z.string().nullable(),
    deleted: z.boolean(),
    boundaryDigest: z.string().nullable(),
  })),
});

const ReadBoundariesInputSchema = z.strictObject({
  regionIds: z.array(regionId).max(maximumBoundaryIds).describe(
    "The ids of the cities whose boundary to read.",
  ),
});
const ReadBoundariesOutputSchema = z.strictObject({
  boundaries: z.array(z.strictObject({
    regionId,
    revision: RegionBoundaryRevisionSchema,
    bbox: RegionBoundsSchema,
    wkb: z.base64().describe("The boundary as well-known binary, base64 encoded."),
  })),
});

const ClassifyPointsInputSchema = z.strictObject({
  requests: z.array(z.strictObject({
    regionId,
    revision: RegionBoundaryRevisionSchema,
    points: z.array(RegionPointSchema).max(maximumPointsPerQuery).describe("[longitude, latitude] pairs."),
  })).max(maximumPointQueries),
});
const ClassifyPointsOutputSchema = z.strictObject({
  classifications: z.array(z.strictObject({
    regionId,
    inside: z.array(z.boolean()).nullable().describe(
      "Which points are inside, in input order; null when that revision is no longer the current one.",
    ),
  })),
});

const ReadNeighboringCitiesInputSchema = z.strictObject({
  cityRegionId: regionId.describe("The city whose neighboring cities to read."),
});
const ReadNeighboringCitiesOutputSchema = z.strictObject({
  cities: z.array(z.strictObject({ id: regionId, name: z.string() })),
});

/**
 * The batch reads the providers service makes of the catalog, over the network. They are for services: the model is
 * never offered them, so it never carries a region id or pays for these tools.
 */
export function registerCityBatchTools(
  server: McpServer,
  batches: ICityBatches,
  regions: Pick<IRegionRepository, "readNeighboringCities">,
  log: ResultLog,
): void
{
  server.registerTool(
    "read_regions",
    {
      description:
        "Reads many regions at once, each with its country already resolved. An id not known is left out.",
      inputSchema: ReadRegionsInputSchema.shape,
      outputSchema: ReadRegionsOutputSchema.shape,
      annotations: { readOnlyHint: true },
    },
    async (input) =>
      sized(log, "read_regions", async () => ({ regions: [...await batches.readRegions(input.ids)] })),
  );
  server.registerTool("read_boundaries", {
    description:
      "Reads the current boundary of many cities at once. A city whose boundary is not available is left out.",
    inputSchema: ReadBoundariesInputSchema.shape,
    outputSchema: ReadBoundariesOutputSchema.shape,
    annotations: { readOnlyHint: true },
  }, async (input) =>
    sized(log, "read_boundaries", async () => ({
      boundaries: (await batches.readBoundaries(input.regionIds)).map((boundary) => ({
        ...boundary,
        wkb: Buffer.from(boundary.wkb).toString("base64"),
      })),
    })));
  server.registerTool("classify_points", {
    description:
      "Tells, for many cities at once, which of the given points are inside each city at the given boundary revision.",
    inputSchema: ClassifyPointsInputSchema.shape,
    outputSchema: ClassifyPointsOutputSchema.shape,
    annotations: { readOnlyHint: true },
  }, async (input) =>
    sized(log, "classify_points", async () => ({
      classifications: (await batches.classifyPoints(input.requests)).map((result) => ({
        regionId: result.regionId,
        inside: result.inside === null ? null : [...result.inside],
      })),
    })));
  server.registerTool("read_neighboring_cities", {
    description:
      "Reads the cities of the same country that share a stretch of border with a city. A city that is not known, or has no known boundary, has none.",
    inputSchema: ReadNeighboringCitiesInputSchema.shape,
    outputSchema: ReadNeighboringCitiesOutputSchema.shape,
    annotations: { readOnlyHint: true },
  }, async (input) =>
    sized(log, "read_neighboring_cities", async () => ({
      cities: (await regions.readNeighboringCities(input.cityRegionId)).map(({ id, name }) => ({ id, name })),
    })));
}
