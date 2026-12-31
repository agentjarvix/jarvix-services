/** One result of a web search: the page's title, its address and the excerpt the search engine shows. */
export interface WebSearchResult
{
  readonly title: string;
  readonly url: string;
  readonly content: string;
}

export interface WebPageLimits
{
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly maxRedirects: number;
}

/** For whom a page is read: a service that draws it serves the tenants in turns. */
export interface WebPageCaller
{
  readonly platformId: string;
  readonly tenantId: string;
  readonly agentId: string;
}

/** The text of a page, or why none could be read. */
export interface WebPageRead
{
  readonly text: string;
  readonly failure: string | null;
}

/** What providers reads of the web: a search that counts against the monthly quota, and the pages it returned. */
export interface IWebSearch
{
  /** Throws WebSearchQuotaExhausted when the month's quota is spent. */
  search(query: string, timeoutMs: number): Promise<readonly WebSearchResult[]>;
  /** Only a page this search returned. */
  open(source: WebSearchResult, limits: WebPageLimits, caller: WebPageCaller): Promise<WebPageRead>;
}
