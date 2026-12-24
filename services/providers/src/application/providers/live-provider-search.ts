import type { ProviderSearchResult } from "../../domain/repositories/provider/provider-operations.ts";
import {
  type GooglePlacesProviderSearch,
  googlePlacesProviderWriteRequest,
} from "./google-places-provider-search.ts";
import {
  type LiveProviderSearchRequest,
  type LiveProviderSearchResult,
  ProviderDiscoveryEligibilityUnavailable,
} from "./provider-discovery-contract.ts";
import type { DiscoveredProvider } from "./provider-discovery-merge.ts";
import type { ProviderSourceWriter } from "./provider-write-contract.ts";

export interface LiveProviderSearchDependencies
{
  readonly places: Pick<GooglePlacesProviderSearch, "search">;
  readonly writer: ProviderSourceWriter;
}

type SourceStatus = NonNullable<ProviderSearchResult["sources"]>[number]["status"];

/** The live sources one search reads. Today that is Google Places; the web source waits for its analysis boundary. */
export async function liveProviderSearch(
  dependencies: LiveProviderSearchDependencies,
  request: LiveProviderSearchRequest,
): Promise<LiveProviderSearchResult>
{
  const candidates: DiscoveredProvider[] = [];
  let placesStatus: SourceStatus = "UNAVAILABLE";
  const read = await dependencies.places.search({
    operationId: `${request.operationId}:places`,
    serviceQuery: request.query,
    location: request.location,
    deadline: request.deadline,
  }).catch(() => null);
  if (read !== null)
  {
    if (read.status === "QUOTA_EXHAUSTED") placesStatus = "QUOTA_EXHAUSTED";
    else if (read.status === "COMPLETE" || read.status === "OUTSIDE_CITY")
    {
      placesStatus = read.status;
      if (read.candidates.length > 0)
      {
        let saved: DiscoveredProvider[] = [];
        try
        {
          const writes = read.candidates.map((candidate) =>
            googlePlacesProviderWriteRequest(
              request.operationId,
              candidate,
              new Date(read.observedAt).toISOString(),
            )
          );
          const timeout = request.deadline - Date.now();
          if (timeout <= 0) throw new Error("Places deadline expired");
          const written = await dependencies.writer.write(writes, { signal: AbortSignal.timeout(timeout) });
          if (written.length !== read.candidates.length) throw new Error("Places writer unavailable");
          for (const [index, entry] of written.entries())
          {
            const candidate = read.candidates[index];
            if (!("provider" in entry) || candidate === undefined)
            {
              throw new Error("Places writer refused candidate");
            }
            saved.push({
              provider: entry.provider,
              evidence: { source: "GOOGLE_PLACES", place: candidate.place, location: candidate.location },
            });
          }
        }
        catch
        {
          return { candidates, sources: [{ source: "GOOGLE_PLACES", status: "UNAVAILABLE" }] };
        }
        try
        {
          saved = [
            ...(request.acceptSource === undefined
              ? saved
              : await request.acceptSource("GOOGLE_PLACES", saved)),
          ];
        }
        catch (error)
        {
          if (!(error instanceof ProviderDiscoveryEligibilityUnavailable)) throw error;
          return { candidates, sources: [{ source: "GOOGLE_PLACES", status: "UNAVAILABLE" }] };
        }
        candidates.push(...saved);
      }
    }
  }
  return { candidates, sources: [{ source: "GOOGLE_PLACES", status: placesStatus }] };
}
