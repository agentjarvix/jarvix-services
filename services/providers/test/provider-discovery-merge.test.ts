import { expect, it } from "vitest";
import { mergeProviderDiscovery } from "../src/application/providers/provider-discovery-merge.ts";
import { providerSearchModelOutput } from "../src/application/providers/provider-model-output.ts";
import {
  providerSearchReferences,
  searchProviderReference,
} from "../src/application/providers/provider-search-references.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import { providerSearchResultFixture } from "./support/provider-search-result-fixture.ts";

it("retains Google Places order in the model projection when a later place is already in the catalog", () =>
{
  const catalog = { ...providerSearchResultFixture(), status: "COMPLETE" as const, reason: null };
  const existing = catalog.hits[0]?.provider;
  if (existing === undefined) throw new Error("Missing Provider");
  const first = Provider.parse({ ...existing.toJSON(), providerId: "019b1000-0000-7000-8000-000000000099" });
  const result = mergeProviderDiscovery(catalog, [{
    provider: first,
    evidence: {
      source: "GOOGLE_PLACES",
      place: { id: "first", rating: 4.8, userRatingCount: 25 },
      location: "UNCONFIRMED",
    },
  }, {
    provider: existing,
    evidence: {
      source: "GOOGLE_PLACES",
      place: { id: "second", rating: 4.6, userRatingCount: 90 },
      location: "UNCONFIRMED",
    },
  }]);
  expect(result.hits[0]?.provider.providerId).toBe(existing.providerId);
  expect(result.hits.filter((hit) => hit.provider.providerId === existing.providerId)).toHaveLength(1);
  // The model reads each Provider by its stable search reference, never by its ID.
  const references = providerSearchReferences([result]);
  // Each Places hit keeps its rating for the model, in the search order; the catalog-only hit has none.
  const other = catalog.hits[1]?.provider;
  if (other === undefined) throw new Error("Missing catalog Provider");
  expect(
    providerSearchModelOutput(result).hits.map((
      hit,
    ) => [hit.providerReference, hit.rating, hit.userRatingCount]),
  )
    .toEqual([
      [searchProviderReference(references, existing.providerId), 4.6, 90],
      [searchProviderReference(references, first.providerId), 4.8, 25],
      [searchProviderReference(references, other.providerId), undefined, undefined],
    ]);
  expect(result.hits.find((hit) => hit.provider.providerId === first.providerId)?.evidence).toContainEqual({
    source: "GOOGLE_PLACES",
    place: { id: "first", rating: 4.8, userRatingCount: 25 },
    location: "UNCONFIRMED",
  });
  const limited = mergeProviderDiscovery(catalog, [{
    provider: first,
    evidence: { source: "GOOGLE_PLACES", place: { id: "first" }, location: "UNCONFIRMED" },
  }, {
    provider: existing,
    evidence: { source: "GOOGLE_PLACES", place: { id: "second" }, location: "UNCONFIRMED" },
  }], { results: 1, bytes: 65536 });
  expect(limited.placesOrder).toEqual([existing.providerId]);
});

it("keeps catalog order and combines evidence for the same canonical Provider", () =>
{
  const catalog = { ...providerSearchResultFixture(), status: "COMPLETE" as const, reason: null };
  const firstHit = catalog.hits[0];
  if (firstHit === undefined) throw new Error("Missing Provider");
  const existing = firstHit.provider;
  const result = mergeProviderDiscovery(catalog, [{
    provider: existing,
    evidence: { source: "WEB_SEARCH", sourceUrl: "https://example.org/a", serviceDescription: "Limpa ar" },
  }, {
    provider: existing,
    evidence: { source: "GOOGLE_PLACES", place: { id: "place-1" }, location: "UNCONFIRMED" },
  }]);
  expect(result.hits.map((hit) => hit.provider.providerId)).toEqual(
    catalog.hits.map((hit) => hit.provider.providerId),
  );
  expect(result.hits[0]?.evidence).toEqual([{
    source: "WEB_SEARCH",
    sourceUrl: "https://example.org/a",
    serviceDescription: "Limpa ar",
  }, {
    source: "GOOGLE_PLACES",
    place: { id: "place-1" },
    location: "UNCONFIRMED",
  }]);
  expect(result.hits[0]?.score).toBe(catalog.hits[0]?.score);
  expect(result.hits[0]?.matches).toEqual(catalog.hits[0]?.matches);
  // The model reads the web description; the sources themselves stay out of its view.
  expect(providerSearchModelOutput(result).hits[0]).toMatchObject({ serviceDescription: "Limpa ar" });
  expect(providerSearchModelOutput(result).hits[0]).not.toHaveProperty("evidence");
});

it.each(["results", "bytes"] as const)("includes all eligible sources in a saturated %s window", (bound) =>
{
  const catalog = { ...providerSearchResultFixture(), status: "COMPLETE" as const, reason: null };
  const firstHit = catalog.hits[0];
  if (firstHit === undefined) throw new Error("Missing Provider");
  const existing = firstHit.provider;
  const createProvider = (suffix: string) =>
    Provider.parse({
      ...existing.toJSON(),
      providerId: `019b1000-0000-7000-8000-${suffix}`,
    });
  const catalogHits = Array.from({ length: 6 }, (_, index) => ({
    ...firstHit,
    provider: createProvider(String(index + 1).padStart(12, "0")),
  }));
  const saturated = { ...catalog, hits: catalogHits };
  const places = createProvider("000000000099");
  const web = createProvider("000000000098");
  const discovered = [{
    provider: places,
    evidence: {
      source: "GOOGLE_PLACES" as const,
      place: { id: "place-1" },
      location: "UNCONFIRMED" as const,
    },
  }, {
    provider: web,
    evidence: {
      source: "WEB_SEARCH" as const,
      sourceUrl: "https://example.org/b",
      serviceDescription: "Limpa ar",
    },
  }];
  const unconstrained = mergeProviderDiscovery(saturated, discovered);
  const sourceHits = unconstrained.hits.filter((hit) =>
    [places.providerId, web.providerId].includes(hit.provider.providerId)
  );
  const byteLimit =
    Buffer.byteLength(JSON.stringify({ ...saturated, hits: [catalogHits[0], ...sourceHits] }), "utf8") + 128;
  const result = mergeProviderDiscovery(saturated, discovered, {
    results: bound === "results" ? 3 : 20,
    bytes: bound === "bytes" ? byteLimit : 65536,
  });
  const ids = result.hits.map((hit) => hit.provider.providerId);
  expect(ids).toContain(places.providerId);
  expect(ids).toContain(web.providerId);
  expect(ids).toContain(catalogHits[0]?.provider.providerId);
  expect(result).toMatchObject({
    status: "LIMITED",
    reason: bound === "results" ? "RESULT_LIMIT" : "BYTE_LIMIT",
  });
  expect(result.hits.length).toBeLessThanOrEqual(bound === "results" ? 3 : 20);
  expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(
    bound === "bytes" ? byteLimit : 65536,
  );
});

it("projects a hit found only by an external source without a score and keeps it valid prompt data", () =>
{
  const catalog = { ...providerSearchResultFixture(), status: "COMPLETE" as const, reason: null };
  const existing = catalog.hits[0]?.provider;
  if (existing === undefined) throw new Error("Missing Provider");
  const external = Provider.parse({
    ...existing.toJSON(),
    providerId: "019b1000-0000-7000-8000-000000000077",
  });
  const result = mergeProviderDiscovery(catalog, [{
    provider: external,
    evidence: { source: "GOOGLE_PLACES", place: { id: "only-places" }, location: "UNCONFIRMED" },
  }]);
  const hit = result.hits.find((candidate) => candidate.provider.providerId === external.providerId);
  expect(hit?.score).toBeUndefined();
  const projected = providerSearchModelOutput(result);
  const projectedHit = projected.hits.find((candidate) =>
    candidate.providerReference
    === searchProviderReference(providerSearchReferences([result]), external.providerId)
  );
  expect(projectedHit).toBeDefined();
  expect(projectedHit).not.toHaveProperty("score");
});
