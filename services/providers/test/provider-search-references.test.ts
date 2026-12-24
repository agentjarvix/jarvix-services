import { expect, it } from "vitest";
import {
  providerSearchReferences,
  searchProviderReference,
} from "../src/application/providers/provider-search-references.ts";

const first = "019b5000-0000-7000-8000-000000000003";
const second = "019b5000-0000-7000-8000-000000000004";

function result(providerIds: readonly string[])
{
  return { hits: providerIds.map((providerId) => ({ provider: { providerId } })) };
}

/** A reference of a Provider, as the searches that show it name it. */
function referenceOf(providerId: string): string
{
  const reference = searchProviderReference(providerSearchReferences([result([providerId])]), providerId);
  if (reference === undefined) throw new Error("The Provider has no reference");
  return reference;
}

it("derives each Provider's reference from its ID, the same in every search, activation and order", () =>
{
  const references = providerSearchReferences([result([first, second]), result([second, first])]);
  expect(Object.keys(references)).toHaveLength(2);
  expect(references).toEqual(providerSearchReferences([result([second]), result([first])]));
  expect(searchProviderReference(references, second)).toBe(referenceOf(second));
  expect(referenceOf(first)).toMatch(/^S[1-9][0-9]{5}$/u);
  expect(referenceOf(first)).not.toBe(referenceOf(second));
  expect(searchProviderReference(references, "019b5000-0000-7000-8000-0000000000ff")).toBeUndefined();
});

it("names a Provider once, however many searches show it", () =>
{
  const references = providerSearchReferences([
    result([first, second]),
    result([first]),
    result([first, second]),
  ]);
  expect(Object.values(references).sort()).toEqual([first, second].sort());
});
