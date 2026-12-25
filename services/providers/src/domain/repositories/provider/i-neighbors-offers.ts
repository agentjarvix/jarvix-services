import type { ProviderHistoryScope } from "./i-provider-history-repository.ts";

/** The last search of a work that offered the question about the neighboring cities. */
export interface NeighborsOffer
{
  /** The message of the call that offered it; null when that call carried none. */
  readonly messageId: string | null;
}

/**
 * What the service keeps, for each work, of the question about the neighboring cities: a wider search is honored
 * only after the person wrote again, which the service tells by a message other than the one that was offered.
 */
export interface INeighborsOffers
{
  /** The offer of the work's last search; null when that search did not offer the question, or none was made. */
  read(scope: ProviderHistoryScope, work: string): Promise<NeighborsOffer | null>;
  /** The work's last search offered the question, in the call of this message. */
  offer(scope: ProviderHistoryScope, work: string, messageId: string | null): Promise<void>;
  /** The work's last search did not offer the question. */
  clear(scope: ProviderHistoryScope, work: string): Promise<void>;
}
