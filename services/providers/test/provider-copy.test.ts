import { expect, it, vi } from "vitest";
import type { Provider } from "../src/domain/entities/provider/provider.ts";
import type { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerDocument } from "../src/infrastructure/elasticsearch/provider/provider-document.ts";
import {
  copyProviders,
  type ProviderKeyQueries,
} from "../src/infrastructure/provider-copy/copy-providers.ts";
import {
  type IProviderCatalogSource,
  readPreviousProviderDocument,
} from "../src/infrastructure/provider-copy/provider-catalog-source.ts";
import { providerSearchResultFixture } from "./support/provider-search-result-fixture.ts";

function providers(): readonly Provider[]
{
  return providerSearchResultFixture().hits.map((hit) => hit.provider);
}

it("reads a document of the previous catalog without the community fields nothing wrote", () =>
{
  const [provider] = providers();
  if (provider === undefined) throw new Error("Missing Provider");
  const previous = { ...providerDocument(provider), communityBalance: 2, communityRecommendations: [] };
  expect(readPreviousProviderDocument(previous).providerId).toBe(provider.providerId);
  expect(() => readPreviousProviderDocument({ ...providerDocument(provider), somethingElse: 1 })).toThrow();
});

it("walks the source in pages, writes the documents the target lacks and the keys of the live Providers", async () =>
{
  const all = providers();
  const pages = [all.slice(0, 1), all.slice(1)];
  let index = 0;
  const close = vi.fn<IProviderCatalogSource["close"]>(() => Promise.resolve());
  const source: IProviderCatalogSource = {
    open: () => Promise.resolve("view"),
    page: () =>
    {
      const providersOfPage = pages[index] ?? [];
      index++;
      return Promise.resolve({
        providers: providersOfPage,
        cursor: index < pages.length ? `page-${String(index)}` : null,
      });
    },
    close,
  };
  const writeGroup = vi.fn<ElasticsearchProviderRepository["writeGroup"]>().mockResolvedValue(undefined);
  const refresh = vi.fn<ElasticsearchProviderRepository["refresh"]>().mockResolvedValue(undefined);
  const target = {
    readForWrite: () => Promise.resolve(new Map()),
    writeGroup,
    refresh,
  };
  const pool: ProviderKeyQueries = {
    query: () => Promise.resolve({ rows: [{ inserted: "1", existing: "0" }] }),
  };
  const result = await copyProviders(source, target, pool);
  expect(result.providers).toBe(all.length);
  expect(result.written).toBe(all.length);
  expect(writeGroup).toHaveBeenCalledTimes(2);
  expect(writeGroup.mock.calls.map(([, , waitForRefresh]) => waitForRefresh)).toEqual([false, false]);
  expect(refresh).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});
