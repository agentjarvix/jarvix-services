import type {
  ProviderSearchLocation,
  ProviderSearchResult,
} from "../../domain/repositories/provider/provider-operations.ts";
import type { DiscoveredProvider } from "./provider-discovery-merge.ts";

export class ProviderDiscoveryEligibilityUnavailable extends Error
{
  constructor(cause: unknown)
  {
    super("Provider discovery eligibility is unavailable", { cause });
    this.name = "ProviderDiscoveryEligibilityUnavailable";
  }
}

export interface LiveProviderSearchRequest
{
  readonly operationId: string;
  readonly query: string;
  readonly location: ProviderSearchLocation;
  readonly deadline: number;
  readonly acceptSource?: (
    source: "GOOGLE_PLACES" | "WEB_SEARCH",
    candidates: readonly DiscoveredProvider[],
  ) => Promise<readonly DiscoveredProvider[]>;
}
export interface LiveProviderSearchResult
{
  readonly candidates: readonly DiscoveredProvider[];
  readonly sources: NonNullable<ProviderSearchResult["sources"]>;
}
