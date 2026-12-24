import { isDeepStrictEqual } from "node:util";
import { maximumProviderWriteGroupSize } from "../../domain/repositories/provider/provider-operations.ts";
import type { ElasticsearchProviderRepository } from "../elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerKeys } from "../provider-write/provider-writer.ts";
import type { IProviderCatalogSource } from "./provider-catalog-source.ts";

/** The counts a copy of the catalog reports. */
export interface ProviderCopyResult
{
  readonly providers: number;
  /** Providers whose document this run added or changed. */
  readonly written: number;
  readonly deleted: number;
  /** Keys this run inserted. */
  readonly inserted: number;
  /** Keys a run before this one already gave the same Provider. */
  readonly existing: number;
  /** Keys that already named another Provider, which keeps them. */
  readonly conflicts: number;
}

interface ProviderKeyBatchRow
{
  readonly inserted: string;
  readonly existing: string;
}

interface ProviderKeyBatchResult
{
  readonly rows: readonly ProviderKeyBatchRow[];
}

/** What the copy needs of the database: one statement that writes the keys of a page. */
export interface ProviderKeyQueries
{
  query(text: string, values: readonly unknown[]): Promise<ProviderKeyBatchResult>;
}

/**
 * Copies every Provider, with its id and all its facts, from the previous catalog into this one, and writes the
 * provider_key rows of each Provider that is not deleted. It can run again: a document that is already the same is
 * left alone, a changed one is replaced, and a key that already exists is kept. The walk follows the uuidv7 Provider
 * ids, so a shared key stays with the oldest Provider.
 */
export async function copyProviders(
  source: IProviderCatalogSource,
  target: Pick<ElasticsearchProviderRepository, "readForWrite" | "writeGroup" | "refresh">,
  pool: ProviderKeyQueries,
  signal?: AbortSignal,
): Promise<ProviderCopyResult>
{
  const view = await source.open();
  let cursor: string | null = null;
  let providers = 0;
  let written = 0;
  let deleted = 0;
  let inserted = 0;
  let existing = 0;
  let conflicts = 0;
  try
  {
    do
    {
      signal?.throwIfAborted();
      const page = await source.page(view, cursor, maximumProviderWriteGroupSize);
      cursor = page.cursor;
      providers += page.providers.length;
      if (page.providers.length === 0) continue;
      const stored = await target.readForWrite(page.providers.map((provider) => provider.providerId));
      written +=
        page.providers.filter((provider) =>
          !isDeepStrictEqual(provider, stored.get(provider.providerId)?.provider)
        ).length;
      // The copy refreshes the index once, after its last page.
      await target.writeGroup(page.providers, stored, false);
      const keys: string[] = [];
      const owners: string[] = [];
      for (const provider of page.providers)
      {
        if (provider.deletedAt !== undefined)
        {
          deleted++;
          continue;
        }
        for (const key of providerKeys(provider))
        {
          keys.push(key);
          owners.push(provider.providerId);
        }
      }
      if (keys.length === 0) continue;
      // The final SELECT sees provider_key as it was before this INSERT, so "existing" counts earlier runs only.
      const [counts] = (await pool.query(
        `WITH claimed AS (SELECT * FROM unnest($1::text[], $2::uuid[]) AS claimed(key, provider_id)),
          added AS (
            INSERT INTO public.provider_key (key, provider_id) SELECT key, provider_id FROM claimed
            ON CONFLICT (key) DO NOTHING RETURNING key
          )
          SELECT (SELECT count(*) FROM added) AS inserted,
            (SELECT count(*) FROM claimed JOIN public.provider_key AS stored USING (key, provider_id)) AS existing`,
        [keys, owners],
      )).rows;
      if (counts === undefined) throw new Error("Provider copy batch returned no key counts");
      inserted += Number(counts.inserted);
      existing += Number(counts.existing);
      conflicts += keys.length - Number(counts.inserted) - Number(counts.existing);
    }
    while (cursor !== null);
  }
  finally
  {
    await source.close(view);
  }
  await target.refresh();
  return { providers, written, deleted, inserted, existing, conflicts };
}
