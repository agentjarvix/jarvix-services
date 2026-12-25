import { type OvertureAsset } from "@agentjarvix/sdk/overture";
import type { RegionBoundaryGeometry } from "@agentjarvix/sdk/region-boundary";
import { z } from "zod";

export interface OvertureBoundary extends RegionBoundaryGeometry
{
  readonly municipalityCode: string | null;
  readonly city: string;
  readonly countryCode?: string | undefined;
  readonly contentHash: string;
}

const OverturePositionSchema = z.tuple([z.number(), z.number()]).readonly();

export type OverturePosition = z.infer<typeof OverturePositionSchema>;

export interface OvertureTaxonomyEntry
{
  readonly code: string;
  readonly hierarchy: readonly string[];
  readonly label: string;
}

export interface OvertureTaxonomy
{
  readonly version: string;
  readonly contentHash: string;
  readonly entries: readonly OvertureTaxonomyEntry[];
}

export interface OverturePublication
{
  readonly release: string;
  readonly previousRelease: string | null;
  readonly assets: readonly OvertureAsset[];
  readonly taxonomy: OvertureTaxonomy;
  readonly changelog: readonly OvertureAsset[];
}

const OvertureAddressSchema = z.strictObject({
  freeform: z.string().nullable(),
  locality: z.string().nullable(),
  postcode: z.string().nullable(),
  region: z.string().nullable(),
  country: z.string().nullable(),
});

export type OvertureAddress = Readonly<z.infer<typeof OvertureAddressSchema>>;

export const OverturePlaceSchema = z.strictObject({
  id: z.string(),
  position: OverturePositionSchema,
  names: z.array(z.string()).readonly(),
  categoryCodes: z.array(z.string()).readonly(),
  phones: z.array(z.string()).readonly(),
  emails: z.array(z.string()).readonly(),
  links: z.array(z.string()).readonly(),
  addresses: z.array(OvertureAddressSchema).readonly(),
  confidence: z.number().nullable(),
  operatingStatus: z.string().nullable(),
  contentHash: z.string(),
});

export type OverturePlace = Readonly<z.infer<typeof OverturePlaceSchema>>;

export const OvertureCursorSchema = z.strictObject({ asset: z.number(), row: z.number() });

export type OvertureCursor = Readonly<z.infer<typeof OvertureCursorSchema>>;

export type OvertureFootprint = Pick<OvertureBoundary, "bbox"> | readonly Pick<OvertureBoundary, "bbox">[];

export const OvertureGroupCursorSchema = z.strictObject({ asset: z.number(), group: z.number() });

export type OvertureGroupCursor = Readonly<z.infer<typeof OvertureGroupCursorSchema>>;

export const OvertureLookupBatchSchema = z.strictObject({
  places: z.array(OverturePlaceSchema).readonly(),
  cursor: OvertureGroupCursorSchema.nullable(),
  scanned: z.number(),
});

export type OvertureLookupBatch = Readonly<z.infer<typeof OvertureLookupBatchSchema>>;

export const OvertureBatchSchema = z.strictObject({
  places: z.array(OverturePlaceSchema).readonly(),
  cursor: OvertureCursorSchema.nullable(),
  scanned: z.number(),
});

export type OvertureBatch = Readonly<z.infer<typeof OvertureBatchSchema>>;

const OvertureChangeSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(["added", "removed", "data_changed", "unchanged"]),
});

export type OvertureChange = Readonly<z.infer<typeof OvertureChangeSchema>>;

export const OvertureChangeBatchSchema = z.strictObject({
  changes: z.array(OvertureChangeSchema).readonly(),
  cursor: OvertureCursorSchema.nullable(),
});

export type OvertureChangeBatch = Readonly<z.infer<typeof OvertureChangeBatchSchema>>;

export interface OvertureAttempt<Value>
{
  readonly value?: Value;
  readonly failure?: string;
  readonly retryable?: boolean;
}

export interface IOvertureSource
{
  releases(catalogUrl: string, signal?: AbortSignal): Promise<readonly string[]>;
  publication(catalogUrl: string, release: string, signal?: AbortSignal): Promise<OverturePublication>;
  batch(
    assets: readonly OvertureAsset[],
    cursor: OvertureCursor,
    limit: number,
    boundary: OvertureFootprint | null,
    ids: readonly string[] | null,
    signal?: AbortSignal,
  ): Promise<OvertureBatch>;
  lookupGroup(
    assets: readonly OvertureAsset[],
    cursor: OvertureGroupCursor,
    ids: readonly string[],
  ): Promise<OvertureLookupBatch>;
  changes(
    assets: readonly OvertureAsset[],
    cursor: OvertureCursor,
    limit: number,
    boundary: OvertureFootprint,
  ): Promise<OvertureChangeBatch>;
}
