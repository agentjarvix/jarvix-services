import type { RegionKind } from "../../entities/catalog/region.ts";
import type { RegionBoundaryRevision, RegionPoint } from "./i-region-repository.ts";

/** What another service reads of a region: the hierarchy is cities-of-world's, so the country is already resolved. */
export interface RegionView
{
  readonly id: string;
  readonly name: string;
  readonly kind: RegionKind;
  readonly municipalityCode: string | null;
  /** The code of the country the region is in, when it has one. */
  readonly countryCode: string | null;
  readonly deleted: boolean;
  readonly boundaryDigest: string | null;
}

/** The current boundary of a city: its revision, its box and the boundary itself as well-known binary. */
export interface CityBoundaryView
{
  readonly regionId: string;
  readonly revision: RegionBoundaryRevision;
  readonly bbox: readonly [number, number, number, number];
  readonly wkb: Uint8Array;
}

/** Points to test against one city at one boundary revision. */
export interface CityPointsQuery
{
  readonly regionId: string;
  readonly revision: RegionBoundaryRevision;
  readonly points: readonly RegionPoint[];
}

/** Which of the points are inside, in input order; null when the exact revision is no longer current. */
export interface CityPointsResult
{
  readonly regionId: string;
  readonly inside: readonly boolean[] | null;
}

/** What other services ask of the catalog. Every call takes many ids or points at once, so a caller never loops. */
export interface ICityBatches
{
  /** An id the catalog does not know is absent from the result. */
  readRegions(ids: readonly string[]): Promise<readonly RegionView[]>;
  /** The current boundary of each live CITY; one whose boundary is unavailable is absent. */
  readBoundaries(regionIds: readonly string[]): Promise<readonly CityBoundaryView[]>;
  /** One result for each query, in input order. */
  classifyPoints(queries: readonly CityPointsQuery[]): Promise<readonly CityPointsResult[]>;
}
