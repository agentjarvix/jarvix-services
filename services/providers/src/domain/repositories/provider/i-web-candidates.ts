import type { ProviderHistoryScope } from "./i-provider-history-repository.ts";

/** What a search keeps of a page it returned: where it is, the telephone it writes, its title and its excerpt. */
export interface WebCandidateToKeep
{
  readonly url: string;
  readonly phone: string;
  readonly title: string;
  readonly excerpt: string;
}

export interface KeptWebCandidate extends WebCandidateToKeep
{
  readonly id: string;
  /** When the search read the page. */
  readonly observedAt: string;
}

/** The web pages a tenant's searches returned, kept for a short time and promoted by id. */
export interface IWebCandidates
{
  /** The ids of the candidates, in the order given. */
  keep(scope: ProviderHistoryScope, candidates: readonly WebCandidateToKeep[]): Promise<readonly string[]>;
  /** The candidate of this tenant that has not expired; null for an unknown or expired id. */
  take(scope: ProviderHistoryScope, id: string): Promise<KeptWebCandidate | null>;
}
