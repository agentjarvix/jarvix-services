import { WebSearchQuotaExhausted } from "../../domain/exceptions/provider/web-search-quota-exhausted.ts";
import type { ITavilyQuota } from "../../domain/repositories/provider/i-search-quota.ts";
import type { IWebSearch } from "../../domain/repositories/provider/i-web-search.ts";
import { type TavilySearch, TavilySearchError, type TavilySearchResult } from "../tavily/tavily-search.ts";
import { type PageLimits, type PageReadResult, readPublicPage } from "./public-page-reader.ts";

/** Results and page contents are transient and must not be checkpointed or logged. */
export class WebSearch implements IWebSearch
{
  private readonly observedSources = new WeakSet<TavilySearchResult>();

  constructor(
    private readonly quota: ITavilyQuota,
    private readonly tavily: Pick<TavilySearch, "search">,
    private readonly cap: number,
    private readonly readPage: typeof readPublicPage = readPublicPage,
  )
  {}

  async search(query: string, timeoutMs: number): Promise<readonly TavilySearchResult[]>
  {
    const reservation = await this.quota.reserve(this.cap);
    if (reservation === null) throw new WebSearchQuotaExhausted();
    try
    {
      const results = await this.tavily.search(query, timeoutMs);
      for (const result of results) this.observedSources.add(result);
      return results;
    }
    catch (error)
    {
      if (error instanceof TavilySearchError && error.code === "HTTP_ERROR" && error.status === 432)
      {
        await this.quota.exhaust(reservation);
        throw new WebSearchQuotaExhausted();
      }
      throw error;
    }
  }

  async open(source: TavilySearchResult, limits: PageLimits): Promise<PageReadResult>
  {
    if (!this.observedSources.has(source)) throw new Error("Page was not returned by this search");
    return this.readPage(source, limits);
  }
}
