import { expect, it } from "vitest";
import { providerSearchModelOutput } from "../src/application/providers/provider-model-output.ts";
import { providerSearchResultFixture } from "./support/provider-search-result-fixture.ts";

it("keeps contact values out of the model's view of a Provider search so a summary cannot show a phone", () =>
{
  const result = providerSearchResultFixture();
  const raw = result.hits.flatMap((hit) => hit.provider.contactCandidates ?? []);
  expect(raw.length).toBeGreaterThan(0);
  const projected = providerSearchModelOutput(result);
  const serialized = JSON.stringify(projected);
  for (const contact of raw) expect(serialized).not.toContain(contact.value);
  // Each contact keeps its position in the Provider's contacts, which code resolves.
  for (const [index, hit] of result.hits.entries())
  {
    expect(projected.hits[index]?.contacts).toEqual(
      (hit.provider.contactCandidates ?? []).map((contact, position) => ({
        index: position,
        kind: contact.kind,
        whatsapp: "UNVERIFIED",
      })),
    );
  }
});

it("gives each hit a ready contactReference naming its Provider, for the model to copy", () =>
{
  const result = providerSearchResultFixture();
  const projected = providerSearchModelOutput(result);
  expect(result.hits.length).toBeGreaterThan(0);
  for (const [index, hit] of result.hits.entries())
  {
    expect(projected.hits[index]?.contactReference).toBe(`provider:${hit.provider.providerId}`);
  }
});
