import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  OvertureBatchSchema,
  OvertureChangeBatchSchema,
  OvertureCursorSchema,
  OvertureGroupCursorSchema,
  OvertureLookupBatchSchema,
  type OverturePlace,
  OverturePlaceSchema,
} from "../src/application/overture/overture-source-contract.ts";

interface IngestionSchemaFixture
{
  readonly name: string;
  readonly schema: z.ZodType;
  readonly value: unknown;
}

const place: OverturePlace = {
  id: "place-1",
  position: [-54.58, -25.54],
  names: ["Pool technician"],
  categoryCodes: ["pool_service"],
  phones: [],
  emails: [],
  links: [],
  addresses: [{ freeform: null, locality: "Foz", postcode: null, region: "PR", country: "BR" }],
  confidence: null,
  operatingStatus: null,
  contentHash: "existing-content-hash",
};

const fixtures: readonly IngestionSchemaFixture[] = [
  { name: "Overture place", schema: OverturePlaceSchema, value: place },
  { name: "Overture cursor", schema: OvertureCursorSchema, value: { asset: 2, row: 200 } },
  { name: "Overture group cursor", schema: OvertureGroupCursorSchema, value: { asset: 2, group: 3 } },
  {
    name: "Overture batch",
    schema: OvertureBatchSchema,
    value: { places: [place], cursor: { asset: 2, row: 200 }, scanned: 10 },
  },
  {
    name: "Overture lookup",
    schema: OvertureLookupBatchSchema,
    value: { places: [place], cursor: null, scanned: 10 },
  },
  {
    name: "Overture changes",
    schema: OvertureChangeBatchSchema,
    value: { changes: [{ id: "place-1", kind: "data_changed" }], cursor: null },
  },
];

describe("canonical ingestion checkpoint schemas", () =>
{
  it.each(fixtures)(
    "validates $name after JSON serialization and supplies both JSON Schema directions",
    async ({ schema, value }) =>
    {
      const serialized: unknown = JSON.parse(JSON.stringify(value));
      expect(schema.parse(serialized)).toEqual(value);
      expect((await schema["~standard"].validate(serialized)).issues).toBeUndefined();
      expect(z.toJSONSchema(schema, { io: "input" })).toMatchObject({ type: "object" });
      expect(z.toJSONSchema(schema, { io: "output" })).toMatchObject({ type: "object" });
    },
  );

  it("rejects changed batch shapes without coercion or opaque native metadata", () =>
  {
    expect(OverturePlaceSchema.safeParse({ ...place, position: [1, 2, 3] }).success).toBe(false);
    expect(
      OvertureChangeBatchSchema.safeParse({ changes: [{ id: "place-1", kind: "unknown" }], cursor: null })
        .success,
    ).toBe(false);
    expect(OvertureBatchSchema.safeParse({ places: [], cursor: null, scanned: 0, runId: "native" }).success)
      .toBe(false);
  });
});
