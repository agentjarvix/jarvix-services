import { z } from "zod";

const IbgeCode = z.object({
  code: z.string().regex(/^\d{7}$/u),
  stateAbbreviation: z.string().regex(/^[A-Z]{2}$/u),
});
export const OvertureBridgeInputsSchema = z.object({
  wikidata: z.string().min(1),
  osm: z.string().min(1),
  ibge: z.array(IbgeCode).nonempty(),
});
export const OvertureIbgeBridgeSchema = OvertureBridgeInputsSchema.extend({
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type OvertureIbgeBridge = z.infer<typeof OvertureIbgeBridgeSchema>;

export const overtureDivisionsWorkflowId = "overture-divisions";
export const pinOvertureBridgeStepId = "pin-municipality-bridge";
export const publishOvertureDivisionsStepId = "publish-divisions-release";

export const OvertureDivisionReleaseSchema = z.strictObject({
  release: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/u),
});
export const OverturePinnedReleaseSchema = OvertureDivisionReleaseSchema.extend({
  bridge: OvertureIbgeBridgeSchema,
});
export const OverturePublicationResultSchema = z.strictObject({
  loaded: z.int().nonnegative(),
  conflicts: z.array(z.strictObject({ reference: z.string(), detail: z.string() })).readonly(),
});
export type OverturePinnedRelease = z.infer<typeof OverturePinnedReleaseSchema>;
export type OverturePublicationResult = z.infer<typeof OverturePublicationResultSchema>;

export interface OvertureDivisionsOperations
{
  captureBridge(signal: AbortSignal): Promise<OvertureIbgeBridge>;
  publish(input: OverturePinnedRelease, signal: AbortSignal): Promise<OverturePublicationResult>;
}
