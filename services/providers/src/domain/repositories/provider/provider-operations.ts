import { z } from "zod";
import { ProviderCoordinatesSchema } from "../../entities/provider/provider-facts.ts";
import { Provider } from "../../entities/provider/provider.ts";

export const ProviderPageSchema = z.strictObject({
  providers: z.array(Provider.schema).readonly(),
  cursor: z.string().nullable(),
  contextRestored: z.boolean(),
});

type ProviderPageState = Omit<z.infer<typeof ProviderPageSchema>, "providers">;

export interface ProviderPage extends ProviderPageState
{
  readonly providers: readonly Provider[];
}

export type ProviderSourceOrdering = "PROVIDER_ID" | "SOURCE_ID";

/** Wording and constraints selected by planning; no execution authority or search DSL. */
export const ProviderSearchCriteriaSchema = z.strictObject({
  terms: z.array(z.string().trim().min(1).max(160)).min(1).max(8).readonly(),
  location: z.strictObject({
    city: z.string().trim().min(1).max(120),
    country: z.string().trim().min(1).max(120).optional(),
    subdivision: z.string().trim().min(1).max(120).optional(),
    neighborhood: z.string().trim().min(1).max(120).optional(),
  }).optional(),
  excludedTerms: z.array(z.string().trim().min(1).max(160)).max(8).default([]).readonly(),
  excludedNames: z.array(z.string().trim().min(1).max(160)).max(10).default([]).readonly(),
  preferredNames: z.array(z.string().trim().min(1).max(160)).max(10).default([]).readonly(),
  coverage: z.enum(["POSSIBLE", "DECLARED", "CONFIRMED"]).default("POSSIBLE"),
});

export type ProviderSearchCriteria = z.infer<typeof ProviderSearchCriteriaSchema>;

/** Resolved from the current domain Region, never generated as an identifier by a model. */
export const ProviderSearchLocationSchema = z.strictObject({
  regionId: z.uuidv7(),
  /** The canonical parent city when regionId identifies a neighborhood. Optional for retained earlier results. */
  cityRegionId: z.uuidv7().optional(),
  city: z.string().trim().min(1),
  neighboringCities: z.array(z.strictObject({
    regionId: z.uuidv7(),
    city: z.string().trim().min(1),
  })).readonly().optional(),
  countryCode: z.string().regex(/^[A-Z]{2}$/u).optional(),
  neighborhood: z.string().trim().min(1).optional(),
});

export type ProviderSearchLocation = z.infer<typeof ProviderSearchLocationSchema>;

export const ProviderSearchAccessSchema = z.strictObject({
  requestMessageId: z.uuidv7(),
  responseConversationId: z.uuidv7(),
  personId: z.uuidv7(),
  sourceContentHash: z.string().regex(/^[a-f0-9]{64}$/u),
});

export type ProviderSearchAccess = z.infer<typeof ProviderSearchAccessSchema>;

export const ProviderSearchLimitsSchema = z.strictObject({
  results: z.int().min(1).max(20),
  bytes: z.int().min(1024).max(65536),
});

export type ProviderSearchLimits = z.infer<typeof ProviderSearchLimitsSchema>;

/** Internal, preordered signals; producers decide their meaning under Case authority. */
export const ProviderSearchSignalsSchema = z.strictObject({
  history: z.array(z.strictObject({ providerId: z.uuidv7(), order: z.int(), tiebreak: z.int() })).readonly(),
  preferredProviderIds: z.array(z.uuidv7()).readonly(),
  avoidedProviderIds: z.array(z.uuidv7()).readonly(),
}).superRefine((signals, context) =>
{
  if (new Set(signals.history.map((entry) => entry.providerId)).size !== signals.history.length)
  {
    context.addIssue({ code: "custom", message: "Provider history order must be unique per Provider." });
  }
});
export type ProviderSearchSignals = z.infer<typeof ProviderSearchSignalsSchema>;
export type ProviderSearchPreferences = Pick<
  ProviderSearchSignals,
  "preferredProviderIds" | "avoidedProviderIds"
>;

export const ProviderDiscoveryCandidateSchema = z.discriminatedUnion("source", [
  z.object({ providerId: z.uuidv7(), source: z.literal("GOOGLE_PLACES") }),
  z.object({ providerId: z.uuidv7(), source: z.literal("WEB_SEARCH"), sourceRecordId: z.string().min(1) }),
]);
export type ProviderDiscoveryCandidate = z.infer<typeof ProviderDiscoveryCandidateSchema>;

/** Bare counts of what Cases outside the requester's audience recorded for a Provider: no who, when or which Case. */
export interface ProviderAnonymousCaseHistory
{
  readonly resolved: number;
  readonly failed: number;
}

/** Whether a Provider replied to Jarvix's contact on one Case and how fast; a send that never went is no contact. */
export interface ProviderContactHistory
{
  readonly replied: boolean;
  readonly firstReplyMinutes?: number;
}

/** How a Case ended; the Case entity that owns this enumeration is not in this service. */
export type ProviderCaseResult = "RESOLVED" | "FAILED" | "CANCELLED";

/** The part of a Case's outcome that the history keeps. */
export interface ProviderCaseOutcome
{
  readonly result: ProviderCaseResult;
}

/**
 * At most one latest attributable outcome or selection per authorized Case and Provider, plus one contact record
 * when that Case contacted the Provider. A replied contact scores one up; an unanswered one scores nothing.
 */
export interface ProviderCaseHistoryContribution
{
  readonly outcome?: ProviderCaseOutcome;
  readonly selected: boolean;
  readonly contact?: ProviderContactHistory;
}

export const ProviderSearchMatchSchema = z.strictObject({
  field: z.enum([
    "names",
    "descriptions",
    "classifications",
    "locations",
    "serviceAreas",
    "contactCandidates",
  ]),
  index: z.int().nonnegative(),
});

export type ProviderSearchMatch = z.infer<typeof ProviderSearchMatchSchema>;

/** Fields retained from the Places Text Search result in the authorized Case read. */
export const ProviderSearchPlaceSchema = z.object({
  id: z.string().min(1),
  displayName: z.object({ text: z.string(), languageCode: z.string().optional() }).optional(),
  internationalPhoneNumber: z.string().optional(),
  rating: z.number().optional(),
  userRatingCount: z.int().nonnegative().optional(),
  formattedAddress: z.string().optional(),
  businessStatus: z.string().optional(),
  location: ProviderCoordinatesSchema.optional(),
});

export const ProviderSearchSourceEvidenceSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("WEB_SEARCH"),
    sourceUrl: z.url(),
    serviceDescription: z.string().trim().min(1),
  }),
  z.strictObject({
    source: z.literal("GOOGLE_PLACES"),
    place: ProviderSearchPlaceSchema,
    location: z.enum(["WITHIN_CITY", "UNCONFIRMED"]),
  }),
]);

export type ProviderSearchSourceEvidence = z.infer<typeof ProviderSearchSourceEvidenceSchema>;

/** How the Provider answered the contacts of the requester's own Cases, and their Groups' when authorized. */
export const ProviderContactSummarySchema = z.strictObject({
  contacted: z.int().positive(),
  replied: z.int().nonnegative(),
  medianFirstReplyMinutes: z.int().nonnegative().optional(),
});
export type ProviderContactSummary = z.infer<typeof ProviderContactSummarySchema>;

export const ProviderSearchHitSchema = z.strictObject({
  provider: Provider.schema,
  score: z.number().nonnegative().describe("Catalog text retrieval relevance.").optional(),
  matches: z.array(ProviderSearchMatchSchema).readonly(),
  evidence: z.array(ProviderSearchSourceEvidenceSchema).min(1).readonly().optional(),
  uncertainties: z.array(
    z.enum(["CAPABILITY_UNCONFIRMED", "COVERAGE_UNCONFIRMED", "WHATSAPP_UNVERIFIED", "SOURCE_ABSENT"]),
  ).readonly(),
  contactHistory: ProviderContactSummarySchema.optional(),
}).superRefine((hit, context) =>
{
  if (
    hit.score === undefined
      ? hit.matches.length > 0 || hit.evidence === undefined
      : hit.matches.length === 0
  )
  {
    context.addIssue({
      code: "custom",
      message: "A hit requires catalog relevance and matches, live source evidence, or both.",
    });
  }
  for (const match of hit.matches)
  {
    if (hit.provider[match.field]?.[match.index] === undefined)
    {
      context.addIssue({
        code: "custom",
        message: "Match evidence must reference an existing canonical Provider fact.",
      });
    }
  }
});

type ProviderSearchHitState = Omit<z.infer<typeof ProviderSearchHitSchema>, "provider">;
export interface ProviderSearchHit extends ProviderSearchHitState
{
  readonly provider: Provider;
}

/** Finite Provider discovery under one authorized Case read. */
export const ProviderSearchResultSchema = z.strictObject({
  status: z.enum(["COMPLETE", "LIMITED", "CLARIFICATION_REQUIRED"]),
  placesOrder: z.array(z.uuidv7()).readonly().optional(),
  sources: z.array(z.strictObject({
    source: z.enum(["CATALOG", "OVERTURE", "WEB_SEARCH", "GOOGLE_PLACES"]),
    status: z.enum(["COMPLETE", "UNAVAILABLE", "NOT_APPLICABLE", "QUOTA_EXHAUSTED", "OUTSIDE_CITY"]),
  })).readonly().optional(),
  location: ProviderSearchLocationSchema.nullable(),
  hits: z.array(ProviderSearchHitSchema).max(20).readonly(),
  reason: z.enum([
    "RESULT_LIMIT",
    "BYTE_LIMIT",
    "LOCATION_REQUIRED",
    "LOCATION_UNKNOWN",
    "LOCATION_AMBIGUOUS",
  ]).nullable(),
}).superRefine((result, context) =>
{
  const clarification = result.status === "CLARIFICATION_REQUIRED";
  if (
    clarification !== (result.location === null)
    || (clarification && (result.hits.length !== 0 || !result.reason?.startsWith("LOCATION_")))
    || (result.status === "COMPLETE" && result.reason !== null)
    || (result.status === "LIMITED" && !["RESULT_LIMIT", "BYTE_LIMIT"].includes(result.reason ?? ""))
    || new Set(result.hits.map((hit) => hit.provider.providerId)).size !== result.hits.length
  )
  {
    context.addIssue({
      code: "custom",
      message: "Search disposition, scope, bounds and unique Provider identities must agree.",
    });
  }
});

type ProviderSearchResultState = Omit<z.infer<typeof ProviderSearchResultSchema>, "hits">;
export interface ProviderSearchResult extends ProviderSearchResultState
{
  readonly hits: readonly ProviderSearchHit[];
}

export const maximumProviderWriteGroupSize = 500;
