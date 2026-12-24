import { describe, expect, it } from "vitest";
import {
  decodeRegionBoundary,
  regionBoundaryContains,
  type RegionBoundaryPolygon,
} from "../src/application/catalog/region-boundary.ts";

const outerRing: RegionBoundaryPolygon[number] = [[10, 30], [20, 30], [20, 40], [10, 40], [10, 30]];
const hole: RegionBoundaryPolygon[number] = [[13, 33], [17, 33], [17, 37], [13, 37], [13, 33]];
const island: RegionBoundaryPolygon[number] = [[24, 32], [27, 32], [27, 38], [24, 38], [24, 32]];

function geometryHeader(type: number, count: number): Buffer
{
  const header = Buffer.alloc(9);
  header.writeUInt8(1);
  header.writeUInt32LE(type, 1);
  header.writeUInt32LE(count, 5);
  return header;
}

function polygonWkb(rings: RegionBoundaryPolygon): Buffer
{
  const encodedRings = rings.map((ring) =>
  {
    const encoded = Buffer.alloc(4 + ring.length * 16);
    encoded.writeUInt32LE(ring.length);
    for (const [index, [longitude, latitude]] of ring.entries())
    {
      encoded.writeDoubleLE(longitude, 4 + index * 16);
      encoded.writeDoubleLE(latitude, 12 + index * 16);
    }
    return encoded;
  });
  return Buffer.concat([geometryHeader(3, rings.length), ...encodedRings]);
}

describe("Region boundary geometry", () =>
{
  it("decodes a polygon from a byte view and retains its outer edges but excludes holes and their edges", () =>
  {
    const wkb = Buffer.concat([Buffer.from([0]), polygonWkb([outerRing, hole])]).subarray(1);
    const boundary = decodeRegionBoundary(wkb);
    if (typeof boundary === "string") throw new Error(`Invalid fixture: ${boundary}`);

    expect(boundary.bbox).toEqual([10, 30, 20, 40]);
    expect(regionBoundaryContains(boundary, [12, 35])).toBe(true);
    expect(regionBoundaryContains(boundary, [10, 35])).toBe(true);
    expect(regionBoundaryContains(boundary, [20, 40])).toBe(true);
    expect(regionBoundaryContains(boundary, [15, 35])).toBe(false);
    expect(regionBoundaryContains(boundary, [13, 35])).toBe(false);
    expect(regionBoundaryContains(boundary, [13, 33])).toBe(false);
    expect(regionBoundaryContains(boundary, [30, 12])).toBe(false);
  });

  it("decodes all MultiPolygon parts and leaves the space between them outside", () =>
  {
    const encoded = Buffer.concat([
      geometryHeader(6, 2),
      polygonWkb([outerRing, hole]),
      polygonWkb([island]),
    ]);
    const boundary = decodeRegionBoundary(encoded);
    if (typeof boundary === "string") throw new Error(`Invalid fixture: ${boundary}`);

    expect(boundary.bbox).toEqual([10, 30, 27, 40]);
    expect(regionBoundaryContains(boundary, [12, 35])).toBe(true);
    expect(regionBoundaryContains(boundary, [25, 35])).toBe(true);
    expect(regionBoundaryContains(boundary, [22, 35])).toBe(false);
    expect(regionBoundaryContains(boundary, [15, 35])).toBe(false);
  });

  it("distinguishes an empty polygon from malformed or unsupported WKB", () =>
  {
    const polygon = polygonWkb([outerRing]);
    const point = Buffer.alloc(21);
    point.writeUInt8(1);
    point.writeUInt32LE(1, 1);

    expect(decodeRegionBoundary(polygonWkb([]))).toBe("EMPTY");
    expect(decodeRegionBoundary(point)).toBe("INVALID");
    expect(decodeRegionBoundary(polygon.subarray(0, -1))).toBe("INVALID");
    expect(decodeRegionBoundary(Buffer.concat([polygon, Buffer.from([0])]))).toBe("INVALID");
    expect(decodeRegionBoundary(polygonWkb([[[181, 30], [20, 30], [20, 40], [181, 30]]])))
      .toBe("INVALID");
  });
});
