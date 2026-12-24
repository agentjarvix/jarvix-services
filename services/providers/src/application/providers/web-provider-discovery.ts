import { Provider } from "../../domain/entities/provider/provider.ts";
import { WebSearchQuotaExhausted } from "../../domain/exceptions/provider/web-search-quota-exhausted.ts";
import type { IWebSearch, WebSearchResult } from "../../domain/repositories/provider/i-web-search.ts";

/** A page can be long: only this many characters of its search excerpt reach the caller. */
export const maximumWebExcerptCharacters = 400;

/** My own number, not Jarvix's: how many of the telephones a page writes one candidate keeps, in page order. */
export const maximumWebPhonesPerCandidate = 3;

/** The limits Jarvix reads a page with today. */
const pageLimits = { maxBytes: 1048576, maxRedirects: 3 } as const;

/** A page that states a telephone: what the caller needs to read it and decide, with no model in between. */
export interface WebProviderCandidate
{
  readonly title: string;
  readonly url: string;
  readonly site: string;
  /** The numbers the page writes, normalized as the catalog normalizes them. */
  readonly phones: readonly string[];
  readonly excerpt: string;
}

export interface WebProviderDiscoveryRequest
{
  readonly query: string;
  readonly deadline: number;
  readonly countryCode?: string;
}

export type WebProviderDiscoveryStatus = "COMPLETE" | "QUOTA_EXHAUSTED" | "UNAVAILABLE";

export interface WebProviderDiscoveryResult
{
  readonly status: WebProviderDiscoveryStatus;
  readonly candidates: readonly WebProviderCandidate[];
  /** How many telephones the pages wrote beyond the candidates' bound. */
  readonly phonesCut: number;
}

/** What the caller reads of one page and one telephone, with the id that promotes it to a Provider. */
export interface PromotableWebCandidate
{
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly site: string;
  readonly phone: string;
  readonly excerpt: string;
}

function siteOf(url: string): string
{
  return new URL(url).hostname.replace(/^www\./u, "");
}

/** Reads the pages one web search returns and keeps those that write a telephone; the caller judges the rest. */
export class WebProviderDiscovery
{
  constructor(private readonly web: IWebSearch)
  {}

  async read(request: WebProviderDiscoveryRequest): Promise<WebProviderDiscoveryResult>
  {
    const remaining = (): number =>
    {
      const timeout = request.deadline - Date.now();
      if (timeout <= 0) throw new Error("Web Provider search timed out");
      return timeout;
    };
    let phonesCut = 0;
    try
    {
      const results = await this.web.search(request.query, remaining());
      const read = await Promise.all(results.map(async (result) => ({
        result,
        page: await this.web.open(result, { ...pageLimits, timeoutMs: remaining() }),
      })));
      const candidates = read.flatMap(({ result, page }): WebProviderCandidate[] =>
      {
        const text = [result.content, page.failure === null ? page.text : ""].join(" ");
        // A page that writes no telephone is no candidate: Jarvix drops a proposal whose phone does not normalize.
        const phones = Provider.telephonesIn(text, request.countryCode);
        if (phones.length === 0) return [];
        phonesCut += Math.max(0, phones.length - maximumWebPhonesPerCandidate);
        return [candidateOf(result, phones.slice(0, maximumWebPhonesPerCandidate))];
      });
      return { status: "COMPLETE", candidates, phonesCut };
    }
    catch (error)
    {
      return {
        status: error instanceof WebSearchQuotaExhausted ? "QUOTA_EXHAUSTED" : "UNAVAILABLE",
        candidates: [],
        phonesCut: 0,
      };
    }
  }
}

function candidateOf(result: WebSearchResult, phones: readonly string[]): WebProviderCandidate
{
  return {
    title: result.title,
    url: result.url,
    site: siteOf(result.url),
    phones,
    excerpt: result.content.slice(0, maximumWebExcerptCharacters),
  };
}
