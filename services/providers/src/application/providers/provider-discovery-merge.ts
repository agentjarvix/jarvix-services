import type { Provider } from "../../domain/entities/provider/provider.ts";
import type {
  ProviderSearchHit,
  ProviderSearchLimits,
  ProviderSearchResult,
  ProviderSearchSourceEvidence,
} from "../../domain/repositories/provider/provider-operations.ts";

export interface DiscoveredProvider
{
  readonly provider: Provider;
  readonly evidence: ProviderSearchSourceEvidence;
  readonly sourceRecordId?: string;
}

/** The canonical writer has already unified identities; retain catalog order and source evidence. */
export function mergeProviderDiscovery(
  catalog: ProviderSearchResult,
  discovered: readonly DiscoveredProvider[],
  limits?: ProviderSearchLimits,
): ProviderSearchResult
{
  const catalogHits: ProviderSearchHit[] = [...catalog.hits];
  const liveHits: ProviderSearchHit[] = [];
  const placesOrder = [
    ...new Set(
      discovered.filter((candidate) => candidate.evidence.source === "GOOGLE_PLACES")
        .map((candidate) => candidate.provider.providerId),
    ),
  ];
  let reason = catalog.status === "LIMITED" ? catalog.reason : null;
  for (const candidate of discovered)
  {
    const hits = [...catalogHits, ...liveHits];
    const index = hits.findIndex((hit) => hit.provider.providerId === candidate.provider.providerId);
    if (index >= 0)
    {
      const hit = hits[index];
      if (hit === undefined) throw new Error("Provider discovery index is unavailable");
      const merged = { ...hit, evidence: [...(hit.evidence ?? []), candidate.evidence] };
      if (index < catalogHits.length) catalogHits[index] = merged;
      else liveHits[index - catalogHits.length] = merged;
    }
    else
    {
      liveHits.push({
        provider: candidate.provider,
        matches: [],
        uncertainties: ["CAPABILITY_UNCONFIRMED", "COVERAGE_UNCONFIRMED", "WHATSAPP_UNVERIFIED"],
        evidence: [candidate.evidence],
      });
    }
  }
  const places = liveHits.filter((hit) => hit.evidence?.some((entry) => entry.source === "GOOGLE_PLACES"));
  const web = liveHits.filter((hit) => !places.includes(hit));
  const ordered: ProviderSearchHit[] = [];
  for (let index = 0; index < Math.max(catalogHits.length, places.length, web.length); index++)
  {
    const round = [catalogHits[index], places[index], web[index]].filter((hit) => hit !== undefined);
    ordered.push(...round);
  }
  const hits: ProviderSearchHit[] = [];
  for (const hit of ordered)
  {
    if (limits !== undefined && hits.length >= limits.results)
    {
      reason ??= "RESULT_LIMIT";
      break;
    }
    const next = [...hits, hit];
    const nextIds = new Set(next.map((candidate) => candidate.provider.providerId));
    if (
      limits !== undefined && Buffer.byteLength(
        JSON.stringify({
          ...catalog,
          hits: next,
          ...(placesOrder.length === 0 ? {} : { placesOrder: placesOrder.filter((id) => nextIds.has(id)) }),
          status: "LIMITED",
          reason: "BYTE_LIMIT",
        }),
        "utf8",
      ) > limits.bytes
    )
    {
      reason = "BYTE_LIMIT";
      break;
    }
    hits.push(hit);
  }
  const includedIds = new Set(hits.map((hit) => hit.provider.providerId));
  return {
    ...catalog,
    hits,
    ...(placesOrder.length === 0 ? {} : { placesOrder: placesOrder.filter((id) => includedIds.has(id)) }),
    ...(reason === null ? {} : { status: "LIMITED" as const, reason }),
  };
}
