import { expect, it, vi } from "vitest";
import {
  maximumWebExcerptCharacters,
  WebProviderDiscovery,
} from "../src/application/providers/web-provider-discovery.ts";
import { WebSearchQuotaExhausted } from "../src/domain/exceptions/provider/web-search-quota-exhausted.ts";
import type {
  IWebSearch,
  WebPageRead,
  WebSearchResult,
} from "../src/domain/repositories/provider/i-web-search.ts";

function web(results: readonly WebSearchResult[], pages: Readonly<Record<string, WebPageRead>>)
{
  const open = vi.fn<IWebSearch["open"]>((source) =>
    Promise.resolve(pages[source.url] ?? { text: "", failure: "NETWORK_ERROR" })
  );
  const search = vi.fn<IWebSearch["search"]>().mockResolvedValue(results);
  return { source: { search, open } satisfies IWebSearch, search, open };
}

const request = { query: "encanador Foz do Iguaçu", deadline: Date.now() + 5000, countryCode: "BR" };

it("returns a page that writes a telephone, with the numbers normalized as the catalog normalizes them", async () =>
{
  const { source, search, open } = web(
    [{ title: "Lima Encanador", url: "https://www.lima.example/contato", content: "Encanador 24 horas" }],
    { "https://www.lima.example/contato": { text: "Ligue (45) 99999-1234 ou 45 3523-0000", failure: null } },
  );
  const result = await new WebProviderDiscovery(source).read(request);
  expect(result.status).toBe("COMPLETE");
  expect(result.candidates).toEqual([{
    title: "Lima Encanador",
    url: "https://www.lima.example/contato",
    site: "lima.example",
    phones: ["+5545999991234", "+554535230000"],
    excerpt: "Encanador 24 horas",
  }]);
  expect(search.mock.calls.map(([query]) => query)).toEqual([request.query]);
  const [page, limits] = open.mock.calls[0] ?? [];
  expect(page?.url).toBe("https://www.lima.example/contato");
  expect([limits?.maxBytes, limits?.maxRedirects]).toEqual([1048576, 3]);
});

it("drops a page that writes no telephone and reads a number from the excerpt when the page cannot be read", async () =>
{
  const { source } = web(
    [
      { title: "No phone", url: "https://a.example/", content: "Encanador sem telefone" },
      { title: "Excerpt only", url: "https://b.example/", content: "Chame +55 45 99999-0000" },
    ],
    { "https://a.example/": { text: "Nada aqui", failure: null } },
  );
  const result = await new WebProviderDiscovery(source).read(request);
  expect(result.candidates.map((candidate) => [candidate.site, candidate.phones])).toEqual([
    ["b.example", ["+5545999990000"]],
  ]);
});

it("caps every excerpt", async () =>
{
  const { source } = web(
    [{ title: "Long", url: "https://a.example/", content: "x".repeat(5000) }],
    { "https://a.example/": { text: "tel 45 99999-0000", failure: null } },
  );
  const result = await new WebProviderDiscovery(source).read(request);
  expect(result.candidates[0]?.excerpt).toHaveLength(maximumWebExcerptCharacters);
});

it("reports an exhausted quota or an unavailable search without candidates", async () =>
{
  const exhausted = web([], {});
  exhausted.search.mockRejectedValue(new WebSearchQuotaExhausted());
  await expect(new WebProviderDiscovery(exhausted.source).read(request)).resolves.toEqual({
    status: "QUOTA_EXHAUSTED",
    candidates: [],
  });
  const broken = web([], {});
  broken.search.mockRejectedValue(new Error("down"));
  await expect(new WebProviderDiscovery(broken.source).read(request)).resolves.toEqual({
    status: "UNAVAILABLE",
    candidates: [],
  });
});
