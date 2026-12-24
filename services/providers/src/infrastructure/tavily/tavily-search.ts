import { z } from "zod";

const TavilyResultSchema = z.object({
  title: z.string(),
  url: z.url(),
  content: z.string(),
});

const TavilyResponseSchema = z.object({
  results: z.array(TavilyResultSchema),
});

export type TavilySearchResult = z.infer<typeof TavilyResultSchema>;
export type TavilySearchErrorCode = "HTTP_ERROR" | "NETWORK_ERROR" | "INVALID_RESPONSE" | "TIMEOUT";

export class TavilySearchError extends Error
{
  constructor(readonly code: TavilySearchErrorCode, readonly status?: number)
  {
    super(`Tavily search failed: ${code}`);
    this.name = "TavilySearchError";
  }
}

/** The caller controls admission and must keep returned source text transient. */
export class TavilySearch
{
  constructor(
    private readonly apiKey: string,
    private readonly fetchRequest: typeof fetch = fetch,
  )
  {}

  async search(query: string, timeoutMs: number): Promise<readonly TavilySearchResult[]>
  {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
    {
      throw new RangeError("Invalid Tavily search timeout");
    }
    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) =>
    {
      timer = setTimeout(() =>
      {
        controller.abort();
        reject(new TavilySearchError("TIMEOUT"));
      }, timeoutMs);
    });
    const operation = async (): Promise<readonly TavilySearchResult[]> =>
    {
      let response: Response;
      try
      {
        response = await this.fetchRequest("https://api.tavily.com/search", {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query, search_depth: "basic", auto_parameters: false }),
          signal: controller.signal,
        });
      }
      catch
      {
        throw new TavilySearchError(controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR");
      }
      if (Date.now() >= deadline) throw new TavilySearchError("TIMEOUT");
      if (!response.ok) throw new TavilySearchError("HTTP_ERROR", response.status);
      let body: unknown;
      try
      {
        body = await response.json();
      }
      catch
      {
        throw new TavilySearchError(controller.signal.aborted ? "TIMEOUT" : "INVALID_RESPONSE");
      }
      if (Date.now() >= deadline) throw new TavilySearchError("TIMEOUT");
      const parsed = TavilyResponseSchema.safeParse(body);
      if (!parsed.success) throw new TavilySearchError("INVALID_RESPONSE");
      return parsed.data.results;
    };
    try
    {
      return await Promise.race([operation(), timeout]);
    }
    finally
    {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
