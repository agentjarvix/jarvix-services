import type { ProviderSearchResult } from "../../domain/repositories/provider/provider-operations.ts";

/**
 * The question to search neighboring cities applies only after a complete local catalog search for the Case city.
 * The publication model and the agreement check share this one predicate.
 */
export function neighboringCitiesQuestionApplies(
  result: Pick<ProviderSearchResult, "status" | "location" | "sources">,
): boolean
{
  return result.status === "COMPLETE" && result.location !== null
    && result.location.neighboringCities === undefined
    && (result.sources === undefined
      || result.sources.some((source) => source.source === "CATALOG" && source.status === "COMPLETE"));
}
