import { z } from "zod";
import type { Region } from "../../entities/catalog/region.ts";

export const RegionBoundaryRevisionSchema = z.strictObject({
  divisionId: z.string().min(1),
  release: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/u),
  boundaryDigest: z.string().regex(/^[0-9a-f]{64}$/u),
}).readonly();

const longitude = z.number().min(-180).max(180);
const latitude = z.number().min(-90).max(90);
export const RegionPointSchema = z.tuple([longitude, latitude]).readonly();
export const RegionBoundsSchema = z.tuple([longitude, latitude, longitude, latitude]).readonly();

export type RegionBoundaryRevision = z.infer<typeof RegionBoundaryRevisionSchema>;
export type RegionPoint = z.infer<typeof RegionPointSchema>;

export interface RegionBoundary
{
  readonly revision: RegionBoundaryRevision;
  readonly bbox: z.infer<typeof RegionBoundsSchema>;
}

export const RegionCityQuerySchema = z.strictObject({
  city: z.string().regex(/\S/u),
  subdivision: z.string().regex(/\S/u).optional(),
  country: z.string().regex(/\S/u).optional(),
});
export type RegionCityQuery = z.infer<typeof RegionCityQuerySchema>;

export const RegionCityMatchSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("FOUND"), regionId: z.uuidv7(), name: z.string() }),
  z.strictObject({ kind: z.literal("UNKNOWN") }),
  z.strictObject({ kind: z.literal("AMBIGUOUS") }),
]);
export type RegionCityMatch = z.infer<typeof RegionCityMatchSchema>;

/** A live city a typed name may mean, with the subdivision that tells same-named cities apart. */
export const RegionCityCandidateSchema = z.strictObject({
  regionId: z.uuidv7(),
  name: z.string().min(1),
  subdivision: z.string().min(1).nullable(),
});
export type RegionCityCandidate = z.infer<typeof RegionCityCandidateSchema>;

export interface IRegionRepository
{
  /** Find the one live city a stated city name (with optional subdivision and country) names. */
  findCity(query: RegionCityQuery): Promise<RegionCityMatch>;
  /**
   * The live cities a typed name may mean, exact names first, then by name; at most eleven, so a full page means
   * the person should narrow it first.
   */
  searchCities(query: RegionCityQuery): Promise<readonly RegionCityCandidate[]>;
  read(id: string): Promise<Region | null>;
  /** Many regions in one call; an unknown id is simply absent from the result. */
  readMany(ids: readonly string[]): Promise<readonly Region[]>;
  save(entity: Region): Promise<void>;
  /** Return null when the current CITY boundary is unavailable. */
  readRegionBoundary(regionId: string): Promise<RegionBoundary | null>;
  /** Return results in input order, or null when the exact current revision is unavailable. */
  classifyRegionPoints(
    regionId: string,
    revision: RegionBoundaryRevision,
    points: readonly RegionPoint[],
  ): Promise<readonly boolean[] | null>;
  /** Return live same-country cities that share a boundary segment with the given city. */
  readNeighboringCities(regionId: string): Promise<readonly Region[]>;
}
