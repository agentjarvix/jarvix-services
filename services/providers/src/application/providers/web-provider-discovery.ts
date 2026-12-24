import { Provider } from "../../domain/entities/provider/provider.ts";
import { WebSearchQuotaExhausted } from "../../domain/exceptions/provider/web-search-quota-exhausted.ts";
import type { IWebSearch, WebSearchResult } from "../../domain/repositories/provider/i-web-search.ts";

/** A page can be long: only this many characters of its search excerpt reach the caller. */
export const maximumWebExcerptCharacters = 400;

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
        const phones = request.countryCode === undefined
          ? []
          : Provider.telephonesIn(text, request.countryCode);
        if (phones.length === 0) return [];
        return [candidateOf(result, phones)];
      });
      return { status: "COMPLETE", candidates };
    }
    catch (error)
    {
      return {
        status: error instanceof WebSearchQuotaExhausted ? "QUOTA_EXHAUSTED" : "UNAVAILABLE",
        candidates: [],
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
