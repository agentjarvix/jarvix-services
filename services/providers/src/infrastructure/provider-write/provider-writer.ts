import type pg from "pg";
import { z } from "zod";
import {
  type ProviderSourceRefusalResult,
  type ProviderSourceRequest,
  ProviderSourceRequestSchema,
  type ProviderSourceResult,
} from "../../application/providers/provider-write-contract.ts";
import type { ProviderIdentifier } from "../../domain/entities/provider/provider-facts.ts";
import { Provider } from "../../domain/entities/provider/provider.ts";
import { ProviderSourceRefusal } from "../../domain/exceptions/provider/provider-source-refusal.ts";
import { ProviderStorageError } from "../../domain/exceptions/provider/provider-storage-error.ts";
import { maximumProviderWriteGroupSize } from "../../domain/repositories/provider/provider-operations.ts";
import { providerSourceProjectionHash } from "../../domain/services/provider/provider-source-proof.ts";
import type { ElasticsearchProviderRepository } from "../elasticsearch/provider/elasticsearch-provider-repository.ts";

/** The requests one transaction writes: each holds its keys' rows while its Providers' documents are written. */
export const providerWriteTransactionSize = 50;

const ProviderSourceRequestsSchema = z.array(ProviderSourceRequestSchema).min(1).max(
  maximumProviderWriteGroupSize,
);

/** PostgreSQL errors that mean the transaction did nothing and the same write may simply run again. */
const transientPostgreSqlCodes: readonly string[] = ["40001", "40P01"];

type ProviderWriteStore = Pick<ElasticsearchProviderRepository, "readForWrite" | "writeGroup" | "delete">;

/** How one write runs. */
export interface ProviderWriteOptions
{
  readonly signal?: AbortSignal;
  /** Called once per committed transaction group with only counts and the time the transaction took. */
  readonly observe?: (observation: ProviderWriteObservation) => void;
  /**
   * Whether a write returns only once search sees its Providers (the default). A writer whose readers do not
   * search what it just wrote may turn this off and skip the wait for the index refresh.
   */
  readonly waitForRefresh?: boolean;
}

/** What one write transaction handled and how long it held its provider_key row locks. */
export interface ProviderWriteObservation
{
  readonly requests: number;
  readonly keys: number;
  readonly milliseconds: number;
  /** Of those milliseconds: waiting for a pool connection, inserting and locking the keys, and the bulk write. */
  readonly poolMilliseconds: number;
  readonly lockMilliseconds: number;
  readonly bulkMilliseconds: number;
}

/** Where one transaction's time went, filled in as it runs. */
interface TransactionTimings
{
  poolMilliseconds: number;
  lockMilliseconds: number;
  bulkMilliseconds: number;
}

interface WrittenGroup
{
  readonly keys: number;
  readonly results: readonly ProviderSourceResult[];
}

interface ProviderKeyRow
{
  readonly key: string;
  readonly provider_id: string;
}

interface InsertedKeyRow
{
  readonly key: string;
}

interface AllocatedIdentityRow
{
  readonly id: string;
}

/** One request with the keys that decide its Provider and the keys it adds. */
interface PreparedRequest
{
  readonly request: ProviderSourceRequest;
  readonly identifier: ProviderIdentifier;
  /** Its phone keys and its own identifier: who owns them owns the source. */
  readonly ownerKeys: readonly string[];
  /** The other identifiers it carries, which must not belong to another Provider. */
  readonly identifierKeys: readonly string[];
  readonly phoneKeyCount: number;
  readonly candidateId: string;
}

function phoneKey(phone: string): string
{
  return `phone:${phone}`;
}

function identifierKey(identifier: ProviderIdentifier): string
{
  const normalized = Provider.normalizeIdentifier(identifier);
  return `id:${normalized.system}:${normalized.value}`;
}

/** Every key a Provider document claims: its phone keys and its source identifiers. */
export function providerKeys(provider: Provider): readonly string[]
{
  return [...provider.phoneKeys.map(phoneKey), ...(provider.identifiers ?? []).map(identifierKey)];
}

function transient(error: unknown): boolean
{
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && transientPostgreSqlCodes.includes(error.code);
}

/**
 * Writes Provider sources in ordinary transactions. The keys of a source (phone keys and identifiers) are rows of
 * provider_key: a transaction inserts the missing ones and locks them all in key order, reads their Providers in real
 * time, merges and writes the changed documents in one bulk request, then commits. Writers that share no key run in
 * parallel; writers that share one serialize on its row. A failed bulk request rolls the keys back and the caller
 * writes again: the merge is keyed by source, so the same write applied twice changes nothing.
 */
/** A failed document write, whose keys are committed because some of its documents may exist. */
class ProviderDocumentWriteError extends Error
{
  constructor(override readonly cause: unknown)
  {
    super("Provider documents were not confirmed", { cause });
  }
}

export class ProviderWriter
{
  constructor(
    private readonly pool: pg.Pool,
    private readonly providers: ProviderWriteStore,
  )
  {}

  async write(
    values: readonly ProviderSourceRequest[],
    options: ProviderWriteOptions = {},
  ): Promise<readonly ProviderSourceResult[]>
  {
    const requests = ProviderSourceRequestsSchema.parse(JSON.parse(JSON.stringify(values)));
    const results: ProviderSourceResult[] = [];
    for (let start = 0; start < requests.length; start += providerWriteTransactionSize)
    {
      options.signal?.throwIfAborted();
      const group = requests.slice(start, start + providerWriteTransactionSize);
      const began = performance.now();
      const timings: TransactionTimings = { poolMilliseconds: 0, lockMilliseconds: 0, bulkMilliseconds: 0 };
      const written = await this.transaction(
        (client) => this.writeGroup(client, group, timings, options.waitForRefresh ?? true),
        timings,
      );
      options.observe?.({
        requests: group.length,
        keys: written.keys,
        milliseconds: Math.round(performance.now() - began),
        poolMilliseconds: Math.round(timings.poolMilliseconds),
        lockMilliseconds: Math.round(timings.lockMilliseconds),
        bulkMilliseconds: Math.round(timings.bulkMilliseconds),
      });
      results.push(...written.results);
    }
    return results;
  }

  /** Mark a Provider deleted and release its keys, so a later source may take them. */
  async delete(providerId: string): Promise<Provider>
  {
    const id = Provider.schema.shape.providerId.parse(providerId);
    return this.transaction(async (client) =>
    {
      await client.query("SELECT key FROM public.provider_key WHERE provider_id=$1 ORDER BY key FOR UPDATE", [
        id,
      ]);
      const deleted = await this.providers.delete(id, new Date().toISOString());
      await client.query("DELETE FROM public.provider_key WHERE provider_id=$1", [id]);
      return deleted;
    });
  }

  private async transaction<Result>(
    execute: (client: pg.PoolClient) => Promise<Result>,
    timings?: TransactionTimings,
  ): Promise<Result>
  {
    const waiting = performance.now();
    const client = await this.pool.connect();
    if (timings !== undefined) timings.poolMilliseconds = performance.now() - waiting;
    try
    {
      await client.query("BEGIN");
      let result: Result;
      try
      {
        result = await execute(client);
      }
      catch (error)
      {
        if (!(error instanceof ProviderDocumentWriteError)) throw error;
        // Part of the bulk request may have reached Elasticsearch: the keys keep naming what it may have written,
        // so the retry merges into those Providers instead of creating them again.
        await client.query("COMMIT");
        throw error.cause;
      }
      await client.query("COMMIT");
      return result;
    }
    catch (error)
    {
      await client.query("ROLLBACK").catch(() => undefined);
      if (transient(error))
      {
        throw new ProviderStorageError("Provider write met a concurrent write and changed nothing", true, {
          cause: error,
        });
      }
      throw error;
    }
    finally
    {
      client.release();
    }
  }

  private async writeGroup(
    client: pg.PoolClient,
    requests: readonly ProviderSourceRequest[],
    timings: TransactionTimings,
    waitForRefresh: boolean,
  ): Promise<WrittenGroup>
  {
    const allocated = (await client.query<AllocatedIdentityRow>(
      "SELECT uuidv7() AS id FROM generate_series(1,$1)",
      [requests.length],
    )).rows;
    const prepared: PreparedRequest[] = requests.map((request, index) =>
    {
      const identifier = Provider.normalizeIdentifier(request.identifier);
      const phones = Provider.phoneKeys(request.contribution).map(phoneKey);
      const own = identifierKey(identifier);
      const candidateId = allocated[index]?.id;
      if (candidateId === undefined) throw new Error("PostgreSQL did not allocate a Provider identity");
      return {
        request,
        identifier,
        ownerKeys: [...phones, own],
        identifierKeys: (request.contribution.identifiers ?? []).map(identifierKey).filter((key) =>
          key !== own
        ),
        phoneKeyCount: phones.length,
        candidateId,
      };
    });
    // A key first claimed in this group is inserted for its first request; key order prevents deadlocks.
    const claimed = new Map<string, string>();
    for (const item of prepared)
    {
      for (const key of [...item.ownerKeys, ...item.identifierKeys])
      {
        if (!claimed.has(key)) claimed.set(key, item.candidateId);
      }
    }
    const keys = [...claimed.keys()].sort();
    const locking = performance.now();
    const inserted = new Set((await client.query<InsertedKeyRow>(
      `INSERT INTO public.provider_key(key, provider_id)
        SELECT key, provider_id FROM unnest($1::text[], $2::uuid[]) AS claimed(key, provider_id) ORDER BY key
        ON CONFLICT (key) DO NOTHING RETURNING key`,
      [keys, keys.map((key) => claimed.get(key))],
    )).rows.map((row) => row.key));
    const locked = (await client.query<ProviderKeyRow>(
      "SELECT key, provider_id FROM public.provider_key WHERE key = ANY($1) ORDER BY key FOR UPDATE",
      [keys],
    )).rows;
    timings.lockMilliseconds = performance.now() - locking;
    // Only keys another Provider already held decide ownership; the ones inserted here are still unclaimed.
    const held = locked.filter((row) => !inserted.has(row.key));
    const stored = await this.providers.readForWrite([...new Set(held.map((row) => row.provider_id))]);
    const owners = new Map(
      held.filter((row) => stored.has(row.provider_id)).map((row) => [row.key, row.provider_id]),
    );
    // A key whose Provider document is not there still names its Provider: the document may be gone, or an earlier
    // write of it may not have landed yet. provider_key is the authority for the id, so the source is written under
    // that id and never under a second one.
    const named = new Map(
      held.filter((row) => !stored.has(row.provider_id)).map((row) => [row.key, row.provider_id]),
    );
    const staged = new Map<string, Provider>();
    const current = (providerId: string): Provider | null =>
      staged.get(providerId) ?? stored.get(providerId)?.provider ?? null;
    const targets: (string | ProviderSourceRefusal)[] = [];
    for (const item of prepared)
    {
      const found = new Set(item.ownerKeys.flatMap((key) =>
      {
        const owner = owners.get(key);
        return owner === undefined ? [] : [owner];
      }));
      if (found.size > 1)
      {
        targets.push(new ProviderSourceRefusal("PHONE_IDENTITY_CONFLICT", item.identifier));
        continue;
      }
      if (found.size === 0 && item.phoneKeyCount === 0)
      {
        targets.push(new ProviderSourceRefusal("NO_USABLE_PHONE", item.identifier));
        continue;
      }
      const target = found.values().next().value
        ?? item.ownerKeys.map((key) => named.get(key)).findLast((providerId) => providerId !== undefined)
        ?? item.candidateId;
      if (item.identifierKeys.some((key) => owners.has(key) && owners.get(key) !== target))
      {
        throw new ProviderStorageError(
          "Source identifier belongs to a different Provider; source not applied",
        );
      }
      const recordedAt = new Date().toISOString();
      let provider: Provider;
      try
      {
        provider = current(target)?.withSource(item.request.contribution, item.identifier, recordedAt)
          ?? Provider.fromSource(item.request.contribution, item.identifier, target, recordedAt);
      }
      catch (error)
      {
        if (!(error instanceof ProviderSourceRefusal)) throw error;
        targets.push(error);
        continue;
      }
      staged.set(target, provider);
      for (const key of providerKeys(provider)) owners.set(key, target);
      targets.push(target);
    }
    await this.synchronizeKeys(client, keys, inserted, staged);
    const writing = performance.now();
    try
    {
      await this.providers.writeGroup([...staged.values()], stored, waitForRefresh);
    }
    catch (error)
    {
      throw new ProviderDocumentWriteError(error);
    }
    finally
    {
      timings.bulkMilliseconds = performance.now() - writing;
    }
    return {
      keys: keys.length,
      results: targets.map((target) =>
      {
        if (target instanceof ProviderSourceRefusal)
        {
          return { refusal: this.refusal(target, owners, current) };
        }
        const provider = staged.get(target);
        if (provider === undefined) throw new ProviderStorageError("Provider group target is missing");
        return { provider };
      }),
    };
  }

  /**
   * The keys follow the documents: each key of a written Provider names it, a key it no longer claims is released,
   * and a key inserted for a refused source is removed.
   */
  private async synchronizeKeys(
    client: pg.PoolClient,
    keys: readonly string[],
    inserted: ReadonlySet<string>,
    staged: ReadonlyMap<string, Provider>,
  ): Promise<void>
  {
    const claimed = new Map<string, string>();
    for (const [providerId, provider] of staged)
    {
      for (const key of providerKeys(provider)) claimed.set(key, providerId);
    }
    const assigned = keys.filter((key) => claimed.has(key));
    await client.query(
      `UPDATE public.provider_key AS target SET provider_id = assigned.provider_id
        FROM unnest($1::text[], $2::uuid[]) AS assigned(key, provider_id)
        WHERE target.key = assigned.key AND target.provider_id <> assigned.provider_id`,
      [assigned, assigned.map((key) => claimed.get(key))],
    );
    const unclaimed = keys.filter((key) => inserted.has(key) && !claimed.has(key));
    if (unclaimed.length > 0)
    {
      await client.query("DELETE FROM public.provider_key WHERE key = ANY($1)", [unclaimed]);
    }
    if (staged.size > 0)
    {
      await client.query(
        "DELETE FROM public.provider_key WHERE provider_id = ANY($1) AND NOT (key = ANY($2))",
        [[...staged.keys()], [...claimed.keys()]],
      );
    }
  }

  /** A refused CNPJ source names the Provider that retains it, with the proof of what that Provider holds. */
  private refusal(
    refusal: ProviderSourceRefusal,
    owners: ReadonlyMap<string, string>,
    current: (providerId: string) => Provider | null,
  ): ProviderSourceRefusalResult
  {
    const identifier = refusal.identifier;
    const result = { reason: refusal.reason, identifier };
    if (identifier.system !== "CNPJ") return result;
    const providerId = owners.get(identifierKey(identifier));
    const provider = providerId === undefined ? null : current(providerId);
    if (provider === null) return result;
    const source = provider.sources.find((entry) =>
      entry.system === "RECEITA_FEDERAL" && entry.recordId === identifier.value
    );
    if (source === undefined) throw new ProviderStorageError("Recognized CNPJ source projection is missing");
    return {
      ...result,
      retained: {
        providerId: provider.providerId,
        providerSourceProjectionHash: providerSourceProjectionHash(provider, source),
      },
    };
  }
}
