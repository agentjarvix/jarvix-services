import { createHash } from "node:crypto";
import { z } from "zod";

/** What numbering needs of a search result: the Providers of its hits, in order. */
export interface SearchedProvider
{
  readonly providerId: string;
}

export interface SearchedHit
{
  readonly provider: SearchedProvider;
}

export interface SearchedProviders
{
  readonly hits: readonly SearchedHit[];
}

/** The Provider of a search result as the model names it: "S" and six digits derived from the Provider's ID. */
export const SearchProviderReferenceSchema = z.string().regex(/^S[1-9][0-9]{5}$/u).describe(
  "The Provider's reference in the search result, such as S482913, as the result shows it.",
);

/** The reference of a Provider: the same in every search, activation and Memory, because it derives from the ID. */
function derivedReference(providerId: string): string
{
  const digest = createHash("sha256").update(providerId).digest();
  return `S${String(100000 + digest.readUInt32BE(0) % 900000)}`;
}

/**
 * Each distinct Provider of the searches gets a code derived from its ID, never from its position: a later search or
 * activation cannot renumber a Provider the Case Memory already names. Two Providers that share a code have no code:
 * each is named by its own Provider ID, which maps to itself, so the ID resolves only for a Provider the searches show.
 */
export function providerSearchReferences(
  results: readonly SearchedProviders[],
): Readonly<Record<string, string>>
{
  const named = new Map<string, Set<string>>();
  for (const result of results)
  {
    for (const hit of result.hits)
    {
      const reference = derivedReference(hit.provider.providerId);
      named.set(reference, (named.get(reference) ?? new Set<string>()).add(hit.provider.providerId));
    }
  }
  const references: Record<string, string> = {};
  for (const [reference, providerIds] of named)
  {
    const [only] = [...providerIds];
    if (providerIds.size === 1 && only !== undefined) references[reference] = only;
    else for (const providerId of providerIds) references[providerId] = providerId;
  }
  return references;
}

/** The reference a Provider has in a set of references, or undefined when it has none. */
export function searchProviderReference(
  references: Readonly<Record<string, string>>,
  providerId: string,
): string | undefined
{
  return Object.entries(references).find(([, candidate]) => candidate === providerId)?.[0];
}
