import type { ProviderIdentifier } from "../../entities/provider/provider-facts.ts";
import type { Provider } from "../../entities/provider/provider.ts";
import type {
  ProviderPage,
  ProviderSearchCriteria,
  ProviderSearchLimits,
  ProviderSearchLocation,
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
