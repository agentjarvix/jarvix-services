import { wkbToGeojson } from "hyparquet/src/wkb.js";
import { z } from "zod";

export type RegionBoundaryPosition = readonly [longitude: number, latitude: number];
export type RegionBoundaryPolygon = readonly (readonly RegionBoundaryPosition[])[];

export interface RegionBoundaryGeometry
{
  readonly polygons: readonly RegionBoundaryPolygon[];
  readonly bbox: readonly [west: number, south: number, east: number, north: number];
}

export type RegionBoundaryDecodeResult = RegionBoundaryGeometry | "INVALID" | "EMPTY";

const positionSchema = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const polygonsSchema = z.array(z.array(z.array(positionSchema)));

/** Decode the WKB of an already identified Region boundary, in longitude/latitude order. */
export function decodeRegionBoundary(wkb: Uint8Array): RegionBoundaryDecodeResult
{
  const reader = { view: new DataView(wkb.buffer, wkb.byteOffset, wkb.byteLength), offset: 0 };
  try
  {
    const geometry = wkbToGeojson(reader);
    if (reader.offset !== wkb.byteLength) return "INVALID";

    const raw = geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.type === "MultiPolygon"
      ? geometry.coordinates
      : [];
    if (raw.length === 0) return "INVALID";

    const { success, data: polygons } = polygonsSchema.safeParse(raw);
    if (!success) return "INVALID";

    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (const position of polygons.flat(2))
    {
      west = Math.min(west, position[0]);
      south = Math.min(south, position[1]);
      east = Math.max(east, position[0]);
      north = Math.max(north, position[1]);
    }
    return west === Infinity ? "EMPTY" : { polygons, bbox: [west, south, east, north] };
  }
  catch
  {
    return "INVALID";
  }
}

function insideRing(point: RegionBoundaryPosition, ring: readonly RegionBoundaryPosition[]): boolean
{
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++)
  {
    const first = ring[index];
    const second = ring[previous];
    if (first === undefined || second === undefined) continue;
    const cross = (point[0] - first[0]) * (second[1] - first[1])
      - (point[1] - first[1]) * (second[0] - first[0]);
    if (
      Math.abs(cross) < 1e-12 && point[0] >= Math.min(first[0], second[0])
      && point[0] <= Math.max(first[0], second[0])
      && point[1] >= Math.min(first[1], second[1]) && point[1] <= Math.max(first[1], second[1])
    ) return true;
    if (
      (first[1] > point[1]) !== (second[1] > point[1])
      && point[0] < (second[0] - first[0]) * (point[1] - first[1]) / (second[1] - first[1]) + first[0]
    ) inside = !inside;
  }
  return inside;
}

/** Include the outer edge of each polygon and exclude holes and their edges. */
export function regionBoundaryContains(
  boundary: RegionBoundaryGeometry,
  point: RegionBoundaryPosition,
): boolean
{
  return boundary.polygons.some((polygon) =>
  {
    const outer = polygon[0];
    return outer !== undefined && insideRing(point, outer)
      && !polygon.slice(1).some((ring) => insideRing(point, ring));
  });
}
