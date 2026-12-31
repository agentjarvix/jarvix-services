import { expect, it, vi } from "vitest";
import {
  maximumWebExcerptCharacters,
  maximumWebPhonesPerCandidate,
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

const request = {
  query: "encanador Foz do Iguaçu",
  cities: ["Foz do Iguaçu", "Santa Terezinha"],
  deadline: Date.now() + 5000,
  caller: { platformId: "app", tenantId: "tenant 1", agentId: "agent 1" },
  countryCode: "BR",
};

it("returns a page that writes a telephone, with the numbers normalized as the catalog normalizes them", async () =>
{
  const { source, search, open } = web(
    [{ title: "Lima Encanador", url: "https://www.lima.example/contato", content: "Encanador 24 horas" }],
    {
      "https://www.lima.example/contato": {
        text: "Ligue (20) 90000-0010 ou 20 3000-0001, em Foz do Iguaçu",
        failure: null,
      },
    },
  );
  const result = await new WebProviderDiscovery(source).read(request);
  expect(result.status).toBe("COMPLETE");
  expect(result.candidates).toEqual([{
    title: "Lima Encanador",
    url: "https://www.lima.example/contato",
    site: "lima.example",
    city: "Foz do Iguaçu",
    phones: ["+5520900000010"],
    excerpt: "Encanador 24 horas",
  }]);
  expect(search.mock.calls.map(([query]) => query)).toEqual([request.query]);
  const [page, limits, caller] = open.mock.calls[0] ?? [];
  expect(caller).toEqual(request.caller);
  expect(page?.url).toBe("https://www.lima.example/contato");
  expect([limits?.maxBytes, limits?.maxRedirects]).toEqual([1048576, 3]);
});

it("drops a page that writes no telephone and reads a number from the excerpt when the page cannot be read", async () =>
{
  const { source } = web(
    [
      { title: "No phone", url: "https://a.example/", content: "Encanador sem telefone" },
      {
        title: "Excerpt only",
        url: "https://b.example/",
        content: "Chame +55 20 99999-0000 (Foz do Iguaçu)",
      },
    ],
    { "https://a.example/": { text: "Nada aqui", failure: null } },
  );
  const result = await new WebProviderDiscovery(source).read(request);
  expect(result.candidates.map((candidate) => [candidate.site, candidate.phones])).toEqual([
    ["b.example", ["+5520999990000"]],
  ]);
});

it("caps every excerpt", async () =>
{
  const { source } = web(
    [{ title: "Long", url: "https://a.example/", content: "x".repeat(5000) }],
    { "https://a.example/": { text: "tel 20 99999-0000 Foz do Iguaçu", failure: null } },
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
    phonesCut: 0,
  });
  const broken = web([], {});
  broken.search.mockRejectedValue(new Error("down"));
  await expect(new WebProviderDiscovery(broken.source).read(request)).resolves.toEqual({
    status: "UNAVAILABLE",
    candidates: [],
    phonesCut: 0,
  });
});

it("keeps the numbers written in international form when the search names no country", async () =>
{
  const { source } = web(
    [
      { title: "International", url: "https://a.example/", content: "Ligue +55 20 90000-0010 Foz do Iguaçu" },
      { title: "National", url: "https://b.example/", content: "Ligue 20 90000-0010 Foz do Iguaçu" },
    ],
    {},
  );
  const result = await new WebProviderDiscovery(source).read({
    query: request.query,
    cities: request.cities,
    deadline: request.deadline,
    caller: request.caller,
  });
  expect(result.candidates.map((candidate) => [candidate.site, candidate.phones])).toEqual([
    ["a.example", ["+5520900000010"]],
  ]);
});

it("keeps the first telephone a page writes, in page order, and counts the ones it cut", async () =>
{
  const { source } = web(
    [{
      title: "Many",
      url: "https://a.example/",
      content: "Foz do Iguaçu +55 20 99999-0001 +55 20 99999-0002 +55 20 99999-0003",
    }],
    { "https://a.example/": { text: "+55 20 99999-0004 +55 20 99999-0005", failure: null } },
  );
  const result = await new WebProviderDiscovery(source).read(request);
  expect(maximumWebPhonesPerCandidate).toBe(1);
  expect(result.candidates[0]?.phones).toEqual(["+5520999990001"]);
  expect(result.phonesCut).toBe(4);
});

it("keeps only a page whose own text states the city the search covers or an agreed neighbor", async () =>
{
  const { source } = web(
    [
      { title: "Here", url: "https://here.example/", content: "ENCANADOR em foz do iguacu, 20 99999-0001" },
      {
        title: "Neighbor",
        url: "https://near.example/",
        content: "Atendemos Santa Terezinha: 20 99999-0002",
      },
      { title: "Elsewhere", url: "https://far.example/", content: "Encanador em Curitiba: 20 99999-0003" },
      { title: "No city", url: "https://none.example/", content: "Encanador 24 horas: 20 99999-0004" },
      { title: "Part of a word", url: "https://part.example/", content: "Foz do Iguaçuense 20 99999-0005" },
    ],
    {},
  );
  const result = await new WebProviderDiscovery(source).read(request);
  expect(result.candidates.map((candidate) => [candidate.site, candidate.city])).toEqual([
    ["here.example", "Foz do Iguaçu"],
    ["near.example", "Santa Terezinha"],
  ]);
});
