import { isDeepStrictEqual } from "node:util";
import { maximumProviderWriteGroupSize } from "../../domain/repositories/provider/provider-operations.ts";
import type { ElasticsearchProviderRepository } from "../elasticsearch/provider/elasticsearch-provider-repository.ts";
import { communityBalance } from "../elasticsearch/provider/provider-document.ts";
import type { IProviderCatalogSource } from "./provider-catalog-source.ts";

/** The counts a reconciliation of the community recommendations reports. */
export interface ProviderReconcileResult
{
  /** Providers of the previous catalog that carry community recommendations. */
  readonly recommended: number;
  /** Providers whose document this run gave the recommendations or changed them. */
  readonly updated: number;
  /** Providers whose document already held the same recommendations. */
  readonly unchanged: number;
  /** Providers this catalog does not hold: the previous catalog got them after the copy. */
  readonly missing: number;
  /** Providers whose document kept changing under the write, so the run gave up on them. */
  readonly conflicts: number;
  /** Providers whose recommendations or balance, read back from this catalog, differ from the previous one's. */
  readonly mismatches: number;
}

/** What the reconciliation needs of the catalog it writes. */
export type ProviderReconcileTarget = Pick<
  ElasticsearchProviderRepository,
  "readForWrite" | "setCommunityRecommendations" | "readCommunityRecommendations" | "refresh"
>;

const attemptsPerProvider = 3;

/**
 * Brings the community recommendations of the previous catalog into this one, to the Providers it holds, and
 * touches nothing else in their documents: what this service wrote since the copy stays. Each write is checked
 * against the version it was read at and, on a conflict, reads the document again. It can run again, and a document
 * that already holds the recommendations is left as it is. At the end it reads every recommended Provider back and
 * compares the counts for and against, and the balance, with the previous catalog's.
 */
export async function reconcileProviders(
  source: IProviderCatalogSource,
  target: ProviderReconcileTarget,
  signal?: AbortSignal,
): Promise<ProviderReconcileResult>
{
  const view = await source.open();
  let cursor: string | null = null;
  let recommended = 0;
  let updated = 0;
  let unchanged = 0;
  let missing = 0;
  let conflicts = 0;
  let mismatches = 0;
  try
  {
    do
    {
      signal?.throwIfAborted();
      const page = await source.page(view, cursor, maximumProviderWriteGroupSize, true);
      cursor = page.cursor;
      const previous = page.providers.filter((provider) => provider.communityRecommendations !== undefined);
      recommended += previous.length;
      for (const provider of previous)
      {
        const recommendations = provider.communityRecommendations ?? [];
        let outcome: "updated" | "unchanged" | "conflict" | "missing" = "conflict";
        for (let attempt = 0; attempt < attemptsPerProvider && outcome === "conflict"; attempt++)
        {
          const stored = (await target.readForWrite([provider.providerId])).get(provider.providerId);
          outcome = stored === undefined
            ? "missing"
            : await target.setCommunityRecommendations(stored, recommendations);
        }
        if (outcome === "updated") updated++;
        else if (outcome === "unchanged") unchanged++;
        else if (outcome === "missing") missing++;
        else conflicts++;
      }
      const readBack = await target.readCommunityRecommendations(
        previous.map((provider) => provider.providerId),
      );
      mismatches += previous.filter((provider) =>
      {
        const held = readBack.get(provider.providerId);
        return held !== undefined
          && !(isDeepStrictEqual(held.communityRecommendations, provider.communityRecommendations)
            && held.communityBalance === communityBalance(provider));
      }).length;
    }
    while (cursor !== null);
  }
  finally
  {
    await source.close(view);
  }
  await target.refresh();
  return { recommended, updated, unchanged, missing, conflicts, mismatches };
}
