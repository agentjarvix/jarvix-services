import { z } from "zod";

/** The Division revision a city's boundary came from, as cities-of-world publishes it. */
export const CityBoundaryRevisionSchema = z.strictObject({
  divisionId: z.string().min(1),
  release: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/u),
  boundaryDigest: z.string().regex(/^[0-9a-f]{64}$/u),
}).readonly();

export type CityBoundaryRevision = z.infer<typeof CityBoundaryRevisionSchema>;

const longitude = z.number().min(-180).max(180);
const latitude = z.number().min(-90).max(90);
export const CityPointSchema = z.tuple([longitude, latitude]).readonly();
export const CityBoundsSchema = z.tuple([longitude, latitude, longitude, latitude]).readonly();

export type CityPoint = z.infer<typeof CityPointSchema>;

/** What providers reads of a region: cities-of-world owns the hierarchy, so the country is already resolved. */
export interface CityRegion
{
  readonly id: string;
  readonly name: string;
  readonly kind: "COUNTRY" | "STATE" | "CITY" | "NEIGHBORHOOD";
  readonly municipalityCode: string | null;
  /** The code of the country this region is in, when it has one. */
  readonly countryCode: string | null;
  readonly deleted: boolean;
  readonly boundaryDigest: string | null;
}

/** A city that shares a stretch of border with another, by cities-of-world's id. */
export interface CityNeighbor
{
  readonly id: string;
  readonly name: string;
}

/** The current boundary of a city: its revision, its box and the boundary itself as well-known binary. */
export interface CityBoundary
{
  readonly regionId: string;
  readonly revision: CityBoundaryRevision;
  readonly bbox: z.infer<typeof CityBoundsSchema>;
  readonly wkb: Uint8Array;
}

/** Points to test against one city at one boundary revision. */
export interface CityPointsRequest
{
  readonly regionId: string;
  readonly revision: CityBoundaryRevision;
  readonly points: readonly CityPoint[];
}

/** Which of the points are inside, in input order; null when the exact revision is no longer current. */
export interface CityPointsClassification
{
  readonly regionId: string;
  readonly inside: readonly boolean[] | null;
}

/**
 * The one way providers asks cities-of-world, over the network. Every call takes many ids or points at once, so a
 * caller never loops over regions; an id cities does not know is absent from the result.
 */
export interface ICities
{
  readRegions(ids: readonly string[]): Promise<readonly CityRegion[]>;
  /** The current boundary of each CITY; one whose boundary is unavailable is absent. */
  readBoundaries(regionIds: readonly string[]): Promise<readonly CityBoundary[]>;
  classifyPoints(requests: readonly CityPointsRequest[]): Promise<readonly CityPointsClassification[]>;
  /** The cities of the same country that share a stretch of border with a city; none when it has no known boundary. */
  readNeighboringCities(cityRegionId: string): Promise<readonly CityNeighbor[]>;
}
