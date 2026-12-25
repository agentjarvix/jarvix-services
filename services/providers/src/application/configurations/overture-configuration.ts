import { compareOvertureReleases } from "@agentjarvix/sdk/overture";
import { z } from "zod";
import { CityBoundaryRevisionSchema } from "../../domain/repositories/cities/i-cities.ts";
import { OvertureLoadProfileSchema } from "../../domain/repositories/provider/overture-load-profile.ts";
import type { OvertureBoundary, OverturePublication } from "../overture/overture-source-contract.ts";
import { PipelineConfiguration, PipelineModeSchema } from "./pipeline-configuration.ts";

export const overturePipelineName = "overture-import";

export const overtureProducerVersion = 4;

export const OvertureWorkflowInputSchema = z.tuple([
  PipelineConfiguration.schema.shape.regionId,
  PipelineModeSchema,
]);

export const OvertureReleaseSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/u);

export class OvertureParameters
{
  static readonly schema = z.strictObject({
    catalogUrl: z.url({ protocol: /^https$/u }),
    municipalityCode: z.string().regex(/^\d{7}$/u).nullable(),
    categoryRoots: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/u)).min(1).nullable(),
  });
  constructor(
    readonly catalogUrl: string,
    readonly municipalityCode: string | null,
    readonly categoryRoots: readonly string[] | null,
  )
  {}
  static parse(value: unknown): OvertureParameters
  {
    const validated = OvertureParameters.schema.parse(value);
    return new OvertureParameters(validated.catalogUrl, validated.municipalityCode, validated.categoryRoots);
  }
}

export class OvertureSettings
{
  static readonly schema = z.strictObject({
    intervalSeconds: z.int().positive(),
    scanBatchSize: z.int().positive(),
    writeBatchSize: z.int().positive(),
    releaseFrom: OvertureReleaseSchema.nullable(),
    releaseThrough: OvertureReleaseSchema.nullable(),
  }).refine((settings) =>
    (settings.releaseFrom === null && settings.releaseThrough === null)
    || (settings.releaseFrom !== null && settings.releaseThrough !== null
      && compareOvertureReleases(settings.releaseFrom, settings.releaseThrough) <= 0), {
    error: "Release bounds must be paired and ordered",
  });
  constructor(
    readonly intervalSeconds: number,
    readonly scanBatchSize: number,
    readonly writeBatchSize: number,
    readonly releaseFrom: string | null,
    readonly releaseThrough: string | null,
  )
  {}
  static parse(value: unknown): OvertureSettings
  {
    const validated = OvertureSettings.schema.parse(value);
    return new OvertureSettings(
      validated.intervalSeconds,
      validated.scanBatchSize,
      validated.writeBatchSize,
      validated.releaseFrom,
      validated.releaseThrough,
    );
  }
}

export interface OvertureAdmission
{
  readonly regionId: string;
  readonly mode: z.infer<typeof PipelineModeSchema>;
  readonly parameters: OvertureParameters;
  readonly boundary: OvertureBoundary;
  readonly regionBoundaries: readonly OvertureRegionBoundary[];
  readonly publication: OverturePublication;
  readonly fingerprint: string;
  readonly observedAt: string;
}

export interface OvertureRegionBoundary
{
  readonly regionId: string;
  readonly boundary: OvertureBoundary;
}

const positionSchema = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);

const assetSchema = z.strictObject({
  url: z.url({ protocol: /^https$/u }),
  size: z.int().positive(),
  etag: z.string().min(1),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
});

const boundarySchema = z.strictObject({
  municipalityCode: z.string().regex(/^\d{7}$/u).nullable(),
  city: z.string().min(1),
  countryCode: z.string().optional(),
  polygons: z.array(z.array(z.array(positionSchema).min(4)).min(1)).min(1),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  contentHash: z.string().min(1),
});

export const OvertureAdmissionSchema = z.strictObject({
  regionId: z.uuidv7(),
  mode: PipelineModeSchema,
  parameters: OvertureParameters.schema,
  boundary: boundarySchema,
  loadProfile: OvertureLoadProfileSchema.optional(),
  boundaryRevision: z.strictObject({
    divisionId: z.string().min(1),
    release: OvertureReleaseSchema,
    boundaryDigest: z.string().min(1),
  }).optional(),
  regionBoundaries: z.array(z.strictObject({ regionId: z.uuidv7(), boundary: boundarySchema })).min(1),
  publication: z.strictObject({
    release: OvertureReleaseSchema,
    previousRelease: OvertureReleaseSchema.nullable(),
    assets: z.array(assetSchema).min(1),
    changelog: z.array(assetSchema),
    taxonomy: z.strictObject({
      version: OvertureReleaseSchema,
      contentHash: z.string().min(1),
      entries: z.array(
        z.strictObject({
          code: z.string().min(1),
          label: z.string().min(1),
          hierarchy: z.array(z.string().min(1)).min(1),
        }),
      ).min(1),
    }),
  }),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  observedAt: z.iso.datetime(),
});

export const OvertureRegionalAdmissionSchema = OvertureAdmissionSchema.omit({
  boundary: true,
  boundaryRevision: true,
  regionBoundaries: true,
}).extend({
  boundary: boundarySchema.omit({ polygons: true }),
  boundaryRevision: CityBoundaryRevisionSchema,
});

export function parseOvertureAdmission(value: unknown): OvertureAdmission
{
  const validated = OvertureAdmissionSchema.parse(value);
  return { ...validated, parameters: OvertureParameters.parse(validated.parameters) };
}
