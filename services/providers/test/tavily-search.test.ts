import { afterEach, expect, it, vi } from "vitest";
import { TavilySearch, TavilySearchError } from "../src/infrastructure/tavily/tavily-search.ts";

afterEach(() => vi.useRealTimers());

it("sends basic search and returns transient page excerpts", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    results: [{ title: "Title", url: "https://example.org/page", content: "Excerpt", score: 0.9 }],
  }));
  const client = new TavilySearch("secret-token", fetchRequest);
  await expect(client.search("private query", 3000)).resolves.toEqual([
    { title: "Title", url: "https://example.org/page", content: "Excerpt" },
  ]);
  expect(fetchRequest).toHaveBeenCalledOnce();
  const [url, options] = fetchRequest.mock.calls[0] ?? [];
  expect(url).toBe("https://api.tavily.com/search");
  expect(options?.method).toBe("POST");
  expect(options?.headers).toEqual({
    Authorization: "Bearer secret-token",
    "Content-Type": "application/json",
  });
  expect(typeof options?.body).toBe("string");
  if (typeof options?.body !== "string") throw new Error("Expected JSON request body");
  expect(JSON.parse(options.body)).toEqual({
    query: "private query",
    search_depth: "basic",
    auto_parameters: false,
  });
});

it("distinguishes an explicit empty result from an invalid response", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [] }))
    .mockResolvedValueOnce(Response.json({ results: null }));
  const client = new TavilySearch("secret-token", fetchRequest);
  await expect(client.search("private query", 3000)).resolves.toEqual([]);
  await expect(client.search("private query", 3000)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});

it.each([400, 401, 429, 432, 500])("reports HTTP %s without leaking response, key or query", async (status) =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(
    new Response("secret-token private query", { status }),
  );
  const client = new TavilySearch("secret-token", fetchRequest);
  const error: unknown = await client.search("private query", 3000).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(TavilySearchError);
  expect(error).toMatchObject({ code: "HTTP_ERROR", status });
  expect(String(error)).not.toContain("secret-token");
  expect(String(error)).not.toContain("private query");
});

it("redacts transport errors and rejects malformed result items", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("secret-token private query"))
    .mockResolvedValueOnce(Response.json({ results: [{ title: "Title", url: 1, content: "text" }] }));
  const client = new TavilySearch("secret-token", fetchRequest);
  const error: unknown = await client.search("private query", 3000).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ code: "NETWORK_ERROR" });
  expect(String(error)).not.toContain("secret-token");
  expect(String(error)).not.toContain("private query");
  await expect(client.search("private query", 3000)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});

it("times out even if the transport never resolves", async () =>
{
  vi.useFakeTimers();
  const fetchRequest = vi.fn<typeof fetch>(() =>
    new Promise<Response>(() =>
    {})
  );
  const client = new TavilySearch("secret-token", fetchRequest);
  const operation = client.search("private query", 50);
  const failure = expect(operation).rejects.toMatchObject({ code: "TIMEOUT" });
  await vi.advanceTimersByTimeAsync(51);
  await failure;
});

it("times out while reading a successful response body", async () =>
{
  vi.useFakeTimers();
  const response = new Response(
    new ReadableStream({
      start()
      {},
    }),
    { status: 200 },
  );
  const client = new TavilySearch("secret-token", vi.fn<typeof fetch>().mockResolvedValue(response));
  const operation = client.search("private query", 50);
  const failure = expect(operation).rejects.toMatchObject({ code: "TIMEOUT" });
  await vi.advanceTimersByTimeAsync(51);
  await failure;
});

it("rejects malformed JSON without retaining its contents", async () =>
{
  const client = new TavilySearch(
    "secret-token",
    vi.fn<typeof fetch>().mockResolvedValue(
      new Response("secret-token private query", { status: 200 }),
    ),
  );
  const error: unknown = await client.search("private query", 3000).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ code: "INVALID_RESPONSE" });
  expect(String(error)).not.toContain("secret-token");
  expect(String(error)).not.toContain("private query");
});
