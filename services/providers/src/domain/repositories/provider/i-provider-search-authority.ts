import { z } from "zod";
import {
  type ProviderSearchAccess,
  type ProviderSearchCriteria,
  ProviderSearchLocationSchema,
  type ProviderSearchResult,
} from "./provider-operations.ts";

export type ProviderSearchScope = Pick<ProviderSearchResult, "location" | "reason">;
export const ProviderSearchScopeSchema = z.union([
  z.strictObject({ location: ProviderSearchLocationSchema, reason: z.null() }),
  z.strictObject({
    location: z.null(),
    reason: z.enum(["LOCATION_REQUIRED", "LOCATION_UNKNOWN", "LOCATION_AMBIGUOUS"]),
  }),
]);

/** Geography from an already authorized Case snapshot, supplied only by its runtime. */
export const ProviderSearchCaseGeographySchema = z.strictObject({
  regionId: z.uuidv7().nullable().optional(),
  cityRegionId: z.uuidv7().nullable().optional(),
}).superRefine((geography, context) =>
{
  if (geography.regionId === undefined && geography.cityRegionId === undefined)
  {
    context.addIssue({ code: "custom", message: "Case Region is required." });
  }
  if (
    geography.regionId !== undefined && geography.cityRegionId !== undefined
    && geography.regionId !== geography.cityRegionId
  )
  {
    context.addIssue({ code: "custom", message: "Legacy geography conflicts with Case Region." });
  }
}).overwrite((geography) =>
{
  const { cityRegionId, ...current } = geography;
  return { ...current, regionId: current.regionId ?? cityRegionId ?? null };
});
export type ProviderSearchCaseGeography = z.infer<typeof ProviderSearchCaseGeographySchema>;

export interface IProviderSearchAuthority
{
  authorize(
    access: ProviderSearchAccess,
    criteria: ProviderSearchCriteria,
    deadline: string,
    timeoutMs: number,
    caseGeography?: ProviderSearchCaseGeography,
  ): Promise<ProviderSearchScope>;
}
