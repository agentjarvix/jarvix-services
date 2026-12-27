import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  ProviderCommunityRecommendationSchema,
  type ProviderIdentifier,
} from "../../../domain/entities/provider/provider-facts.ts";
import { Provider } from "../../../domain/entities/provider/provider.ts";
import { ProviderStorageError } from "../../../domain/exceptions/provider/provider-storage-error.ts";
import type { IProviderRepository } from "../../../domain/repositories/provider/i-provider-repository.ts";
import {
  maximumProviderWriteGroupSize,
  type ProviderDiscoveryCandidate,
  ProviderDiscoveryCandidateSchema,
  type ProviderPage,
  type ProviderSearchCriteria,
  ProviderSearchCriteriaSchema,
  type ProviderSearchLimits,
  ProviderSearchLimitsSchema,
  type ProviderSearchLocation,
  ProviderSearchLocationSchema,
  type ProviderSearchPreferences,
  type ProviderSearchResult,
  type ProviderSearchSignals,
  ProviderSearchSignalsSchema,
  type ProviderSourceOrdering,
} from "../../../domain/repositories/provider/provider-operations.ts";
import { communityBalance, providerDocument, readProviderDocument } from "./provider-document.ts";
import { providerIndex } from "./provider-index.ts";
import {
  eligibleProviderDiscovery,
  providerDiscoveryQuery,
  providerSearchQuery,
  providerSearchResult,
} from "./provider-search-query.ts";

const StoredCommunityRecommendationsSchema = z.object({
  communityRecommendations: z.array(ProviderCommunityRecommendationSchema).optional(),
  communityBalance: z.int().optional(),
});

/** The community part of a stored Provider document: the list, and the balance the ranking reads. */
export type StoredCommunityRecommendations = z.infer<typeof StoredCommunityRecommendationsSchema>;

/** A Provider document with the version a write is checked against. */
export interface StoredProvider
{
  readonly provider: Provider;
  readonly sequenceNumber: number;
  readonly primaryTerm: number;
}

class ElasticsearchProviderRequestError extends ProviderStorageError
{
  constructor(readonly statusCode: number, readonly errorType: unknown, readonly contextMissing = false)
  {
    super("Elasticsearch Provider request failed", contextMissing || statusCode === 429 || statusCode >= 500);
    this.name = "ElasticsearchProviderRequestError";
  }
}

function isObject(value: unknown): value is Record<string, unknown>
{
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function missingSearchContext(value: unknown): boolean
{
  return isObject(value) && (value["type"] === "search_context_missing_exception"
    || (Array.isArray(value["root_cause"]) && value["root_cause"].some(missingSearchContext)));
}

/** A write may wait for the index refresh, which concurrent loads can delay well past a read's timeout. */
const writeTimeoutMs = 60000;

export class ElasticsearchProviderRepository implements IProviderRepository
{
  private readonly views = new Map<string, string>();
  private readonly providerOrderedViews = new Set<string>();
  private readonly restoredViews = new Set<string>();

  private readonly baseUrl: URL;
  private readonly index: ReturnType<typeof providerIndex>;
  private readonly headers: Headers;

  constructor(
    node: string,
    username?: string,
    password?: string,
    private readonly fetchRequest: typeof fetch = fetch,
    indexPrefix?: string,
  )
  {
    this.baseUrl = new URL(node.endsWith("/") ? node : `${node}/`);
    this.index = providerIndex(indexPrefix);
    this.headers = new Headers({ "content-type": "application/json" });
    if (username !== undefined && password !== undefined)
    {
      this.headers.set("authorization", `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`);
    }
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    allowMissing = false,
    ndjson = false,
    timeoutMs = 10000,
  ): Promise<unknown>
  {
    let response: Response;
    let value: unknown;
    try
    {
      response = await this.fetchRequest(new URL(path, this.baseUrl), {
        method,
        headers: this.headers,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined
          ? {}
          : { body: ndjson && typeof body === "string" ? body : JSON.stringify(body) }),
      });
    }
    catch (cause)
    {
      throw new ProviderStorageError("Elasticsearch Provider request outcome is unconfirmed", true, {
        cause,
      });
    }
    try
    {
      value = await response.json();
    }
    catch (cause)
    {
      throw new ProviderStorageError(
        `Elasticsearch Provider response JSON could not be read (HTTP ${String(response.status)})`,
        true,
        { cause },
      );
    }
    if (allowMissing && response.status === 404) return null;
    if (!response.ok)
    {
      const errorType = isObject(value) && isObject(value["error"]) ? value["error"]["type"] : undefined;
      throw new ElasticsearchProviderRequestError(
        response.status,
        errorType,
        response.status === 404 && isObject(value) && missingSearchContext(value["error"]),
      );
    }
    return value;
  }

  async initialize(): Promise<void>
  {
    await this.request("PUT", `_index_template/${this.index.name}`, this.index.template);
    const alias = await this.request("GET", `_alias/${this.index.alias}`, undefined, true);
    if (alias === null)
    {
      try
      {
        await this.request("PUT", this.index.name);
      }
      catch (error)
      {
        if (
          !(error instanceof ElasticsearchProviderRequestError)
          || error.errorType !== "resource_already_exists_exception"
        ) throw error;
      }
    }
    const aliases = await this.request("GET", `_alias/${this.index.alias}`);
    if (!isObject(aliases) || Object.keys(aliases).length !== 1 || aliases[this.index.name] === undefined)
    {
      throw new ProviderStorageError("Provider alias does not resolve to the canonical index");
    }
    await this.updateCompatibleMapping();
  }

  private async updateCompatibleMapping(): Promise<void>
  {
    await this.request("PUT", `${this.index.name}/_mapping`, this.index.template.template.mappings);
  }

  async health(): Promise<void>
  {
    await this.request("POST", `${this.index.alias}/_search?allow_partial_search_results=false`, {
      size: 0,
      query: { match_none: {} },
    });
  }

  async search(
    criteria: ProviderSearchCriteria,
    location: ProviderSearchLocation,
    limits: ProviderSearchLimits,
    timeoutMs: number,
    signals?: ProviderSearchSignals,
  ): Promise<ProviderSearchResult>
  {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0)
    {
      throw new ProviderStorageError("Provider search deadline has expired");
    }
    const input = ProviderSearchCriteriaSchema.parse(criteria);
    const scope = ProviderSearchLocationSchema.parse(location);
    const bounds = ProviderSearchLimitsSchema.parse(limits);
    const ranking = signals === undefined ? undefined : ProviderSearchSignalsSchema.parse(signals);
    if (ranking !== undefined)
    {
      const deadline = Date.now() + timeoutMs;
      const remaining = () =>
      {
        const value = deadline - Date.now();
        if (value <= 0) throw new ProviderStorageError("Provider search deadline has expired");
        return value;
      };
      const view = await this.request(
        "POST",
        `${this.index.alias}/_pit?keep_alive=1m&allow_partial_search_results=false`,
        undefined,
        false,
        false,
        remaining(),
      );
      if (!isObject(view) || typeof view["id"] !== "string")
      {
        throw new ProviderStorageError("Provider search view is invalid");
      }
      let pitId = view["id"];
      try
      {
        const response = await this.request(
          "POST",
          "_search?allow_partial_search_results=false",
          {
            ...providerSearchQuery(input, scope, bounds, remaining(), ranking),
            pit: { id: pitId, keep_alive: "1m" },
          },
          false,
          false,
          remaining(),
        );
        if (isObject(response) && typeof response["pit_id"] === "string") pitId = response["pit_id"];
        remaining();
        return providerSearchResult(response, scope, bounds);
      }
      finally
      {
        await this.request("DELETE", "_pit", { id: pitId }, true, false, Math.max(1, deadline - Date.now()));
        remaining();
      }
    }
    const response = await this.request(
      "POST",
      `${this.index.alias}/_search?allow_partial_search_results=false`,
      providerSearchQuery(input, scope, bounds, timeoutMs),
      false,
      false,
      timeoutMs,
    );
    return providerSearchResult(response, scope, bounds);
  }

  async filterProviderDiscovery<Candidate extends ProviderDiscoveryCandidate>(
    candidates: readonly Candidate[],
    criteria: ProviderSearchCriteria,
    location: ProviderSearchLocation,
    preferences: ProviderSearchPreferences,
    timeoutMs: number,
  ): Promise<Candidate[]>
  {
    if (candidates.length === 0) return [];
    if (candidates.length > maximumProviderWriteGroupSize)
    {
      throw new ProviderStorageError("Provider discovery evaluation exceeds the canonical write batch size");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0)
    {
      throw new ProviderStorageError("Provider discovery deadline has expired");
    }
    const query = providerDiscoveryQuery(
      candidates.map((candidate) => ProviderDiscoveryCandidateSchema.parse(candidate)),
      ProviderSearchCriteriaSchema.parse(criteria),
      ProviderSearchLocationSchema.parse(location),
      ProviderSearchSignalsSchema.parse({ ...preferences, history: [] }),
      timeoutMs,
    );
    const response = await this.request(
      "POST",
      `${this.index.alias}/_search?allow_partial_search_results=false`,
      query,
      false,
      false,
      timeoutMs,
    );
    return eligibleProviderDiscovery(response, candidates);
  }

  async read(providerId: string): Promise<Provider | null>
  {
    return (await this.load(providerId))?.provider ?? null;
  }

  private async load(providerId: string): Promise<StoredProvider | null>
  {
    Provider.schema.shape.providerId.parse(providerId);
    const result = await this.request(
      "GET",
      `${this.index.alias}/_doc/${encodeURIComponent(providerId)}`,
      undefined,
      true,
    );
    if (result === null) return null;
    if (!isObject(result)) throw new ProviderStorageError("Elasticsearch document response is invalid");
    const provider = readProviderDocument(result["_source"]);
    if (provider.providerId !== result["_id"])
    {
      throw new ProviderStorageError("Provider identity differs from its Elasticsearch document ID");
    }
    const sequenceNumber = result["_seq_no"];
    const primaryTerm = result["_primary_term"];
    if (typeof sequenceNumber !== "number" || typeof primaryTerm !== "number")
    {
      throw new ProviderStorageError("Provider version is missing from Elasticsearch");
    }
    return { provider, sequenceNumber, primaryTerm };
  }

  async findByIdentifier(identifier: ProviderIdentifier): Promise<Provider | null>
  {
    return (await this.findByIdentifiers([identifier]))[0] ?? null;
  }

  /**
   * The Provider that owns each identifier, in the order given, from one search. Source identifiers belong to one
   * Provider: an identifier found on two is a storage error.
   */
  async findByIdentifiers(identifiers: readonly ProviderIdentifier[]): Promise<readonly (Provider | null)[]>
  {
    const normalized = identifiers.map((identifier) => Provider.normalizeIdentifier(identifier));
    if (normalized.length === 0) return [];
    const valuesBySystem = new Map<string, Set<string>>();
    for (const { system, value } of normalized)
    {
      valuesBySystem.set(system, (valuesBySystem.get(system) ?? new Set<string>()).add(value));
    }
    const requested = [...valuesBySystem.values()].reduce((total, values) => total + values.size, 0);
    if (requested > maximumProviderWriteGroupSize)
    {
      throw new ProviderStorageError(
        `At most ${String(maximumProviderWriteGroupSize)} identifiers are looked up at once`,
      );
    }
    // Room for a second owner of every identifier, so a duplicate is seen and refused rather than cut off.
    const owners = await this.searchProviders({
      bool: {
        should: [...valuesBySystem].map(([system, values]) => ({
          nested: {
            path: "identifiers",
            query: {
              bool: {
                filter: [
                  { term: { "identifiers.system": system } },
                  { terms: { "identifiers.value": [...values] } },
                ],
              },
            },
          },
        })),
        minimum_should_match: 1,
      },
    }, 2 * requested);
    const ownerOf = new Map<string, Provider>();
    for (const provider of owners)
    {
      for (const entry of provider.identifiers ?? [])
      {
        const key = JSON.stringify([entry.system, entry.value]);
        if (!valuesBySystem.get(entry.system)?.has(entry.value)) continue;
        if (ownerOf.has(key))
        {
          throw new ProviderStorageError("Source identifier belongs to multiple Providers");
        }
        ownerOf.set(key, provider);
      }
    }
    return normalized.map(({ system, value }) => ownerOf.get(JSON.stringify([system, value])) ?? null);
  }

  private async searchProviders(query: unknown, size: number): Promise<readonly Provider[]>
  {
    const result = await this.request(
      "POST",
      `${this.index.alias}/_search?allow_partial_search_results=false`,
      {
        size,
        sort: [{ providerId: "asc" }],
        query,
      },
    );
    if (
      !isObject(result) || result["timed_out"] !== false || !isObject(result["_shards"])
      || result["_shards"]["failed"] !== 0 || !isObject(result["hits"])
      || !Array.isArray(result["hits"]["hits"])
    )
    {
      throw new ProviderStorageError("Provider identity retrieval did not complete", true);
    }
    const providers = result["hits"]["hits"].map((hit: unknown) =>
    {
      if (!isObject(hit)) throw new ProviderStorageError("Provider identity hit is invalid");
      const provider = readProviderDocument(hit["_source"]);
      if (provider.providerId !== hit["_id"])
      {
        throw new ProviderStorageError("Provider identity is invalid");
      }
      return provider;
    });
    if (
      providers.length > size
      || providers.some((provider, index) =>
        index > 0 && provider.providerId <= (providers[index - 1]?.providerId ?? "")
      )
    )
    {
      throw new ProviderStorageError("Provider identity page order is invalid");
    }
    return providers;
  }

  /**
   * Sets the community recommendations of one Provider, and the balance the ranking reads, and nothing else of its
   * document, against the version it was read at. It reports a document that already held them as unchanged, and a
   * version that moved as a conflict for the caller to read again.
   */
  async setCommunityRecommendations(
    stored: StoredProvider,
    recommendations: NonNullable<Provider["communityRecommendations"]>,
  ): Promise<"updated" | "unchanged" | "conflict">
  {
    const provider = Provider.parse({
      ...stored.provider.toJSON(),
      communityRecommendations: recommendations,
    });
    let response: unknown;
    try
    {
      response = await this.request(
        "POST",
        `${this.index.alias}/_update/${provider.providerId}?if_seq_no=${
          String(stored.sequenceNumber)
        }&if_primary_term=${String(stored.primaryTerm)}`,
        {
          doc: {
            communityRecommendations: provider.communityRecommendations,
            communityBalance: communityBalance(provider),
          },
        },
        false,
        false,
        writeTimeoutMs,
      );
    }
    catch (error)
    {
      if (error instanceof ElasticsearchProviderRequestError && error.statusCode === 409) return "conflict";
      throw error;
    }
    const result = isObject(response) ? response["result"] : undefined;
    if (result === "noop") return "unchanged";
    if (result === "updated") return "updated";
    throw new ProviderStorageError("Provider community recommendations outcome is unclear", true);
  }

  /** What these documents hold of the community recommendations, as stored: the list and the balance. */
  async readCommunityRecommendations(
    providerIds: readonly string[],
  ): Promise<ReadonlyMap<string, StoredCommunityRecommendations>>
  {
    const found = new Map<string, StoredCommunityRecommendations>();
    if (providerIds.length === 0) return found;
    const ids = providerIds.map((providerId) => Provider.schema.shape.providerId.parse(providerId));
    const result = await this.request(
      "POST",
      `${this.index.alias}/_mget?_source_includes=communityRecommendations,communityBalance`,
      { ids },
    );
    if (!isObject(result) || !Array.isArray(result["docs"]) || result["docs"].length !== ids.length)
    {
      throw new ProviderStorageError("Provider documents could not be read", true);
    }
    for (const document of result["docs"])
    {
      if (!isObject(document) || "error" in document || typeof document["_id"] !== "string")
      {
        throw new ProviderStorageError("Provider document could not be read", true);
      }
      if (document["found"] !== true) continue;
      found.set(document["_id"], StoredCommunityRecommendationsSchema.parse(document["_source"]));
    }
    return found;
  }

  /**
   * The current documents of these Providers, read in real time without a refresh, with the versions a group write
   * is checked against. A Provider without a document is absent from the result.
   */
  async readForWrite(providerIds: readonly string[]): Promise<ReadonlyMap<string, StoredProvider>>
  {
    const stored = new Map<string, StoredProvider>();
    if (providerIds.length === 0) return stored;
    const ids = providerIds.map((providerId) => Provider.schema.shape.providerId.parse(providerId));
    const result = await this.request("POST", `${this.index.alias}/_mget`, { ids });
    if (!isObject(result) || !Array.isArray(result["docs"]) || result["docs"].length !== ids.length)
    {
      throw new ProviderStorageError("Provider documents for a write could not be read", true);
    }
    for (const document of result["docs"])
    {
      if (!isObject(document) || "error" in document)
      {
        throw new ProviderStorageError("Provider document for a write could not be read", true);
      }
      if (document["found"] !== true) continue;
      const provider = readProviderDocument(document["_source"]);
      const sequenceNumber = document["_seq_no"];
      const primaryTerm = document["_primary_term"];
      if (
        provider.providerId !== document["_id"] || typeof sequenceNumber !== "number"
        || typeof primaryTerm !== "number"
      )
      {
        throw new ProviderStorageError("Provider document for a write is invalid");
      }
      stored.set(provider.providerId, { provider, sequenceNumber, primaryTerm });
    }
    return stored;
  }

  /**
   * Write the changed Providers of one group in one bulk request, each against the version it was read at. The
   * request returns once search sees the written Providers, because their readers search them right after; a caller
   * that does not search them right after may let the next index refresh show them instead.
   */
  async writeGroup(
    providers: readonly Provider[],
    stored: ReadonlyMap<string, StoredProvider>,
    waitForRefresh = true,
  ): Promise<void>
  {
    if (providers.length > maximumProviderWriteGroupSize)
    {
      throw new ProviderStorageError("Provider write group must contain at most 500 entries");
    }
    const mutations = providers.filter((provider) =>
      !isDeepStrictEqual(provider, stored.get(provider.providerId)?.provider)
    );
    if (mutations.length > 0)
    {
      const body = mutations.map((provider) =>
      {
        const current = stored.get(provider.providerId);
        const action = current == null ? "create" : "index";
        return JSON.stringify({
          [action]: {
            _index: this.index.alias,
            _id: provider.providerId,
            ...(current == null ? {} : {
              if_seq_no: current.sequenceNumber,
              if_primary_term: current.primaryTerm,
            }),
          },
        }) + "\n" + JSON.stringify(providerDocument(provider));
      }).join("\n") + "\n";
      const response = await this.request(
        "POST",
        `_bulk?require_alias=true&refresh=${waitForRefresh ? "wait_for" : "false"}`,
        body,
        false,
        true,
        writeTimeoutMs,
      );
      if (
        !isObject(response) || !Array.isArray(response["items"])
        || response["items"].length !== mutations.length
        || typeof response["errors"] !== "boolean"
      )
      {
        throw new ProviderStorageError("Provider group outcome is incomplete", true);
      }
      let rejected = 0;
      let permanentlyRejected = true;
      for (const [index, value] of response["items"].entries())
      {
        const provider = mutations[index];
        const action = provider === undefined || stored.get(provider.providerId) == null ? "create" : "index";
        const item: unknown = isObject(value) ? value[action] : undefined;
        if (
          !isObject(value) || Object.keys(value).length !== 1 || !isObject(item)
          || item["_id"] !== provider?.providerId
          || (item["_index"] !== this.index.name && item["_index"] !== this.index.alias)
          || typeof item["status"] !== "number" || !Number.isInteger(item["status"])
        )
        {
          throw new ProviderStorageError("Provider group item outcome is unconfirmed", true);
        }
        const status = item["status"];
        if (status >= 400 && status <= 599)
        {
          const error = item["error"];
          if (
            !isObject(error) || typeof error["type"] !== "string" || error["type"].trim() === ""
            || typeof error["reason"] !== "string" || error["reason"].trim() === "" || "result" in item
          )
          {
            throw new ProviderStorageError("Provider group item rejection is unconfirmed", true);
          }
          rejected++;
          permanentlyRejected &&= status === 400 || status === 401 || status === 403 || status === 404
            || status === 405 || status === 413 || status === 422;
          continue;
        }
        if (
          item["_index"] !== this.index.name
          || (item["status"] !== 200 && item["status"] !== 201) || "error" in item
          || typeof item["_seq_no"] !== "number" || typeof item["_primary_term"] !== "number"
          || !isObject(item["_shards"]) || item["_shards"]["failed"] !== 0
        )
        {
          throw new ProviderStorageError("Provider group item outcome is unconfirmed", true);
        }
      }
      if (rejected > 0 || response["errors"])
      {
        // Only a complete, internally consistent rejection proves that this attempt mutated nothing.
        const definiteRefusal = response["errors"] && rejected === mutations.length
          && permanentlyRejected;
        throw new ProviderStorageError(
          definiteRefusal
            ? "Provider group was permanently rejected"
            : "Provider group outcome is incomplete",
          !definiteRefusal,
        );
      }
    }
  }

  /** Makes every Provider written so far searchable, for writers that did not wait for the index refresh. */
  async refresh(): Promise<void>
  {
    // It flushes the backlog of writes that did not wait for a refresh, which can outlast a read's timeout.
    await this.request("POST", `${this.index.alias}/_refresh`, undefined, false, false, writeTimeoutMs);
  }

  /** A view sees every Provider written before it was opened, including writes that did not wait for a refresh. */
  async openSourceView(ordering: ProviderSourceOrdering = "SOURCE_ID"): Promise<string>
  {
    await this.refresh();
    const result = await this.request(
      "POST",
      `${this.index.alias}/_pit?keep_alive=5m&allow_partial_search_results=false`,
    );
    if (!isObject(result) || typeof result["id"] !== "string")
    {
      throw new ProviderStorageError("Provider source view is invalid");
    }
    const id = result["id"];
    this.views.set(id, id);
    if (ordering === "PROVIDER_ID") this.providerOrderedViews.add(id);
    return id;
  }

  async closeSourceView(view: string): Promise<void>
  {
    await this.request("DELETE", "_pit", { id: this.views.get(view) ?? view }, true);
    this.views.delete(view);
    this.providerOrderedViews.delete(view);
    this.restoredViews.delete(view);
  }

  async sourcePage(system: string, view: string, cursor: string | null, size: number): Promise<ProviderPage>
  {
    const sort: unknown = cursor === null ? undefined : JSON.parse(cursor);
    const sourceOrdered = Array.isArray(sort) ? sort.length === 3 : !this.providerOrderedViews.has(view);
    if (
      sort !== undefined && (!Array.isArray(sort)
        || (sort.length !== 2 && sort.length !== 3) || typeof sort[0] !== "string"
        || (sourceOrdered
          ? typeof sort[1] !== "string" || typeof sort[2] !== "number"
          : typeof sort[1] !== "number"))
    )
    {
      throw new ProviderStorageError("Provider source cursor is invalid");
    }
    const sourceFilter = {
      bool: {
        filter: [{
          nested: { path: "sources", query: { term: { "sources.system": system } } },
        }],
      },
    };
    const lastProviderId: unknown = Array.isArray(sort) ? sort[sourceOrdered ? 1 : 0] : undefined;
    const lastRecordId: unknown = Array.isArray(sort) && sourceOrdered ? sort[0] : undefined;
    // Provider identity is immutable even when another GERS contribution joins the profile.
    // Source-ordered cursors compare the minimum source key; Provider-ordered cursors compare the UUID.
    const query = sort === undefined ? sourceFilter : sourceOrdered
      ? {
        bool: {
          filter: [sourceFilter],
          must_not: [{
            nested: {
              path: "sources",
              query: {
                bool: {
                  filter: [
                    { term: { "sources.system": system } },
                    { range: { "sources.recordId": { lt: lastRecordId } } },
                  ],
                },
              },
            },
          }],
          minimum_should_match: 1,
          should: [
            {
              bool: {
                must_not: [{
                  nested: {
                    path: "sources",
                    query: {
                      bool: {
                        filter: [
                          { term: { "sources.system": system } },
                          { term: { "sources.recordId": lastRecordId } },
                        ],
                      },
                    },
                  },
                }],
              },
            },
            { range: { providerId: { gt: lastProviderId } } },
          ],
        },
      }
      : { bool: { filter: [sourceFilter, { range: { providerId: { gt: lastProviderId } } }] } };
    return this.page(view, sourceOrdered, {
      size,
      sort: sourceOrdered
        ? [
          {
            "sources.recordId": {
              order: "asc",
              nested: { path: "sources", filter: { term: { "sources.system": system } } },
            },
          },
          { providerId: "asc" },
        ]
        : [{ providerId: "asc" }],
      query,
    });
  }

  /** Pages every Provider of a Provider-ordered view, deleted ones included, whatever its sources. */
  async providerPage(view: string, cursor: string | null, size: number): Promise<ProviderPage>
  {
    const sort: unknown = cursor === null ? undefined : JSON.parse(cursor);
    const lastProviderId: unknown = Array.isArray(sort) ? sort[0] : undefined;
    if (
      sort !== undefined && (!Array.isArray(sort) || sort.length !== 2 || typeof lastProviderId !== "string")
    )
    {
      throw new ProviderStorageError("Provider cursor is invalid");
    }
    return this.page(view, false, {
      size,
      sort: [{ providerId: "asc" }],
      query: lastProviderId === undefined
        ? { match_all: {} }
        : { range: { providerId: { gt: lastProviderId } } },
    });
  }

  private async page(
    view: string,
    sourceOrdered: boolean,
    body: Record<string, unknown>,
  ): Promise<ProviderPage>
  {
    const search = () =>
      this.request("POST", "_search?allow_partial_search_results=false", {
        ...body,
        pit: { id: this.views.get(view) ?? view, keep_alive: "5m" },
      });
    let result: unknown;
    try
    {
      result = await search();
    }
    catch (error)
    {
      if (!(error instanceof ElasticsearchProviderRequestError) || !error.contextMissing) throw error;
      const reopened = await this.openSourceView(sourceOrdered ? "SOURCE_ID" : "PROVIDER_ID");
      this.views.delete(reopened);
      this.providerOrderedViews.delete(reopened);
      this.views.set(view, reopened);
      this.restoredViews.add(view);
      result = await search();
    }
    if (
      !isObject(result) || result["timed_out"] !== false || !isObject(result["_shards"])
      || result["_shards"]["failed"] !== 0 || !isObject(result["hits"])
      || !Array.isArray(result["hits"]["hits"])
    )
    {
      throw new ProviderStorageError("Provider source selection did not complete", true);
    }
    if (typeof result["pit_id"] === "string") this.views.set(view, result["pit_id"]);
    const hits: unknown[] = result["hits"]["hits"];
    const providers = hits.map((hit) =>
    {
      if (!isObject(hit)) throw new ProviderStorageError("Provider source search hit is invalid");
      const provider = readProviderDocument(hit["_source"]);
      if (provider.providerId !== hit["_id"])
      {
        throw new ProviderStorageError("Provider source identity is invalid");
      }
      return provider;
    });
    const last = hits.at(-1);
    const lastSort = isObject(last) ? last["sort"] : undefined;
    if (last !== undefined && !Array.isArray(lastSort))
    {
      throw new ProviderStorageError("Provider source sort is missing");
    }
    const cursorValue = last === undefined ? null : JSON.stringify(lastSort);
    return { providers, cursor: cursorValue, contextRestored: this.restoredViews.has(view) };
  }

  private async persist(provider: Provider, current: StoredProvider | null): Promise<void>
  {
    if (current?.provider === provider) return;
    const version = current === null
      ? ""
      : `&if_seq_no=${String(current.sequenceNumber)}&if_primary_term=${String(current.primaryTerm)}`;
    await this.request(
      "PUT",
      `${this.index.alias}/${
        current === null ? "_create" : "_doc"
      }/${provider.providerId}?require_alias=true&refresh=wait_for${version}`,
      providerDocument(provider),
      false,
      false,
      writeTimeoutMs,
    );
  }

  async delete(providerId: string, deletedAt: string): Promise<Provider>
  {
    for (let attempt = 0; attempt < 3; attempt++)
    {
      const current = await this.load(providerId);
      if (current === null) throw new ProviderStorageError("Provider does not exist");
      if (current.provider.deletedAt !== undefined) return current.provider;
      const provider = Provider.parse({
        ...current.provider.toJSON(),
        deletedAt,
        updatedAt: Date.parse(deletedAt) > Date.parse(current.provider.updatedAt)
          ? deletedAt
          : current.provider.updatedAt,
      });
      try
      {
        await this.persist(provider, current);
        return provider;
      }
      catch (error)
      {
        if (!(error instanceof ElasticsearchProviderRequestError) || error.statusCode !== 409) throw error;
      }
    }
    throw new ProviderStorageError("Provider changed during repeated logical deletion attempts");
  }
}
