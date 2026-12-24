import { describe, expect, it } from "vitest";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import * as knowledge from "../src/domain/repositories/provider/provider-operations.ts";
import {
  ProviderSearchCriteriaSchema,
  ProviderSearchHitSchema,
  ProviderSearchLimitsSchema,
  ProviderSearchResultSchema,
  ProviderSearchSourceEvidenceSchema,
} from "../src/domain/repositories/provider/provider-operations.ts";
import fixture from "./fixtures/provider-search.json" with { type: "json" };

describe("Provider discovery boundary", () =>
{
  it("exports canonical search queries and results without the runtime execution envelope", () =>
  {
    expect(knowledge).toHaveProperty("ProviderSearchCriteriaSchema");
    expect(knowledge).not.toHaveProperty("ProviderSearchRequestSchema");
    expect(knowledge).not.toHaveProperty("ProviderSourceRequestSchema");
    for (
      const removed of [
        "ProviderAssociationResultSchema",
        "ProviderAssociationReview",
        "ProviderAssociationDecision",
        "ProviderAssociationEvidenceSchema",
        "providerAssociationValues",
      ]
    )
    {
      expect(knowledge).not.toHaveProperty(removed);
    }
    expect(knowledge).toHaveProperty("ProviderSearchHitSchema");
    expect(knowledge).toHaveProperty("ProviderSearchResultSchema");
  });

  it("keeps model wording separate from authority, limits, identifiers and query DSL", () =>
  {
    const criteria = { terms: ["plumbing"] };
    expect(ProviderSearchCriteriaSchema.parse(criteria)).toMatchObject({
      coverage: "POSSIBLE",
      excludedNames: [],
    });
    for (
      const field of [
        "contact",
        "access",
        "limits",
        "query",
        "providerId",
        "regionId",
        "deadline",
        "operationId",
        "signals",
      ]
    )
    {
      expect(ProviderSearchCriteriaSchema.safeParse({ ...criteria, [field]: "untrusted" }).success)
        .toBe(false);
    }
    for (const terms of [[], [""], Array.from({ length: 9 }, () => "term")])
    {
      expect(ProviderSearchCriteriaSchema.safeParse({ terms }).success).toBe(false);
    }
    expect(ProviderSearchLimitsSchema.safeParse({ results: 21, bytes: 65536 }).success).toBe(false);
    expect(ProviderSearchLimitsSchema.safeParse({ results: 1, bytes: 65537 }).success).toBe(false);
  });

  it("references canonical fact offsets, preserves sources and rejects invented match references", () =>
  {
    const provider = Provider.parse(fixture.providers[0]);
    const hit = {
      provider,
      score: 42,
      matches: [{ field: "classifications", index: 0 }],
      uncertainties: ["CAPABILITY_UNCONFIRMED", "WHATSAPP_UNVERIFIED"],
    };
    expect(ProviderSearchHitSchema.parse(hit).provider).toEqual(provider);
    expect(
      ProviderSearchHitSchema.safeParse({ ...hit, matches: [{ field: "names", index: 999 }] })
        .success,
    ).toBe(false);
    expect(
      ProviderSearchHitSchema.safeParse({ ...hit, matches: [{ field: "invented", index: 0 }] })
        .success,
    ).toBe(false);
    const result = { status: "COMPLETE", location: fixture.defaultLocation, hits: [hit], reason: null };
    expect(ProviderSearchResultSchema.safeParse(result).success).toBe(true);
    expect(ProviderSearchResultSchema.safeParse({ ...result, hits: [hit, hit] }).success).toBe(
      false,
    );
    expect(ProviderSearchResultSchema.safeParse({ ...result, status: "LIMITED" }).success).toBe(
      false,
    );
    expect(
      ProviderSearchResultSchema.safeParse({
        ...result,
        status: "CLARIFICATION_REQUIRED",
        reason: "LOCATION_UNKNOWN",
      }).success,
    ).toBe(false);
    expect(
      ProviderSearchResultSchema.safeParse({
        status: "CLARIFICATION_REQUIRED",
        location: null,
        hits: [],
        reason: "LOCATION_UNKNOWN",
      }).success,
    ).toBe(true);
  });

  it("retains live evidence in a Case witness without adding catalog matches or changing the legacy result", () =>
  {
    const catalogHit = {
      provider: Provider.parse(fixture.providers[0]),
      score: 42,
      matches: [{ field: "classifications", index: 0 }],
      uncertainties: ["WHATSAPP_UNVERIFIED"],
    };
    const legacyResult = {
      status: "COMPLETE",
      location: fixture.defaultLocation,
      sources: [{ source: "CATALOG", status: "COMPLETE" }, { source: "OVERTURE", status: "NOT_APPLICABLE" }],
      hits: [catalogHit],
      reason: null,
    };
    const legacyWitness: unknown = JSON.parse(JSON.stringify(legacyResult));
    expect(ProviderSearchResultSchema.parse(legacyWitness)).toEqual(legacyWitness);

    const webEvidence = {
      source: "WEB_SEARCH",
      sourceUrl: "https://example.com/plumbing",
      serviceDescription: "Plumbing",
    };
    const placesEvidence = {
      source: "GOOGLE_PLACES",
      place: {
        id: "place-id",
        displayName: { text: "Sample plumbing", languageCode: "en" },
        internationalPhoneNumber: "+14155552671",
        rating: 4.8,
        userRatingCount: 23,
        formattedAddress: "123 Sample Street",
        businessStatus: "OPERATIONAL",
        location: { latitude: 37.77, longitude: -122.42 },
      },
      location: "WITHIN_CITY",
    };
    const liveHit = {
      provider: Provider.parse(fixture.providers[1]),
      matches: [],
      evidence: [placesEvidence],
      uncertainties: ["WHATSAPP_UNVERIFIED"],
    };
    const mixedResult = {
      ...legacyResult,
      sources: [
        ...legacyResult.sources,
        { source: "WEB_SEARCH", status: "COMPLETE" },
        { source: "GOOGLE_PLACES", status: "COMPLETE" },
      ],
      hits: [{ ...catalogHit, evidence: [webEvidence] }, liveHit],
    };
    const mixedWitness: unknown = JSON.parse(JSON.stringify(mixedResult));
    const recovered = ProviderSearchResultSchema.parse(mixedWitness);
    expect(recovered).toEqual(mixedWitness);
    expect(recovered.hits[0]?.score).toBe(42);
    expect(recovered.hits[1]).not.toHaveProperty("score");
    expect(ProviderSearchHitSchema.safeParse({ ...liveHit, evidence: undefined }).success).toBe(
      false,
    );
    expect(ProviderSearchHitSchema.safeParse({ ...liveHit, score: 4.8 }).success).toBe(false);
    expect(ProviderSearchHitSchema.safeParse({ ...catalogHit, score: undefined }).success).toBe(
      false,
    );
    expect(
      ProviderSearchSourceEvidenceSchema.safeParse({ ...webEvidence, excerpt: "Raw page text" })
        .success,
    )
      .toBe(false);
  });
});
