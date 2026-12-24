import type { ProviderIdentifier } from "../../entities/provider/provider-facts.ts";
import type { Provider } from "../../entities/provider/provider.ts";
import type {
  ProviderDiscoveryCandidate,
  ProviderPage,
  ProviderSearchCriteria,
  ProviderSearchLimits,
  ProviderSearchLocation,
  ProviderSearchPreferences,
  ProviderSearchResult,
  ProviderSearchSignals,
  ProviderSourceOrdering,
} from "./provider-operations.ts";

export interface IProviderRepository
{
  search(
    criteria: ProviderSearchCriteria,
    location: ProviderSearchLocation,
    limits: ProviderSearchLimits,
    timeoutMs: number,
    signals?: ProviderSearchSignals,
  ): Promise<ProviderSearchResult>;
  read(providerId: string): Promise<Provider | null>;
  findByIdentifier(identifier: ProviderIdentifier): Promise<Provider | null>;
  /** The Provider owning each identifier in the order given, from one search; null where none owns it. */
  findByIdentifiers(identifiers: readonly ProviderIdentifier[]): Promise<readonly (Provider | null)[]>;
  /** Makes every Provider written so far searchable, for writers that did not wait for the index refresh. */
  refresh(): Promise<void>;
  openSourceView(ordering?: ProviderSourceOrdering): Promise<string>;
  sourcePage(system: string, view: string, cursor: string | null, size: number): Promise<ProviderPage>;
  closeSourceView(view: string): Promise<void>;
  delete(providerId: string, deletedAt: string): Promise<Provider>;
}

/** What a search asks of the catalog about the Providers its live sources found. */
export interface IProviderDiscoveryFilter
{
  /** Which discovered candidates the criteria, the location and the preferences still admit; one search for all. */
  filterProviderDiscovery<Candidate extends ProviderDiscoveryCandidate>(
    candidates: readonly Candidate[],
    criteria: ProviderSearchCriteria,
    location: ProviderSearchLocation,
    preferences: ProviderSearchPreferences,
    timeoutMs: number,
  ): Promise<Candidate[]>;
}
