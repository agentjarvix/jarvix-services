import { expect, it } from "vitest";
import { ProviderSearchCriteriaSchema } from "../src/domain/repositories/provider/provider-operations.ts";
import { providerSearchQuery } from "../src/infrastructure/elasticsearch/provider/provider-search-query.ts";

it("includes neighboring city identities and names in the same catalog query", () =>
{
  const query = JSON.stringify(providerSearchQuery(
    ProviderSearchCriteriaSchema.parse({ terms: ["plumber"] }),
    {
      regionId: "019b1000-0000-7000-8000-000000000001",
      city: "Foz do Iguaçu",
      neighboringCities: [{ regionId: "019b1000-0000-7000-8000-000000000002", city: "Santa Terezinha" }],
    },
    { results: 20, bytes: 65536 },
    5000,
  ));
  expect(query).toContain("019b1000-0000-7000-8000-000000000001");
  expect(query).toContain("019b1000-0000-7000-8000-000000000002");
  expect(query).toContain("Foz do Iguaçu");
  expect(query).toContain("Santa Terezinha");
});
