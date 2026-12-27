import { z } from "zod";
import type { Provider } from "../../domain/entities/provider/provider.ts";
import { ProviderStorageError } from "../../domain/exceptions/provider/provider-storage-error.ts";
import { readProviderDocument } from "../elasticsearch/provider/provider-document.ts";
import { providerIndex } from "../elasticsearch/provider/provider-index.ts";

/** One page of the source catalog and where the next one starts; a null cursor is the end. */
export interface ProviderCatalogPage
{
  readonly providers: readonly Provider[];
  readonly cursor: string | null;
}

/** The previous catalog, read once in a point in time and in Provider order. */
export interface IProviderCatalogSource
{
  open(): Promise<string>;
  /** One page in Provider order; `recommendedOnly` leaves out the Providers without community recommendations. */
  page(
    view: string,
    cursor: string | null,
    size: number,
    recommendedOnly?: boolean,
  ): Promise<ProviderCatalogPage>;
  close(view: string): Promise<void>;
}

const PitSchema = z.object({ id: z.string().min(1) });
const SearchSchema = z.object({
  pit_id: z.string().optional(),
  hits: z.object({
    hits: z.array(z.object({ _id: z.string(), _source: z.unknown(), sort: z.array(z.unknown()) })),
  }),
});

/** Reads the Provider index of a Jarvix that is still running; it never writes there. */
export class ElasticsearchProviderCatalogSource implements IProviderCatalogSource
{
  private readonly baseUrl: URL;
  private readonly alias: string;
  private readonly headers: Headers;
  private readonly pits = new Map<string, string>();

  constructor(
    node: string,
    username: string | undefined,
    password: string | undefined,
    indexPrefix?: string,
    private readonly fetchRequest: typeof fetch = fetch,
  )
  {
    this.baseUrl = new URL(node.endsWith("/") ? node : `${node}/`);
    this.alias = providerIndex(indexPrefix).alias;
    this.headers = new Headers({ "content-type": "application/json" });
    if (username !== undefined && password !== undefined)
    {
      this.headers.set("authorization", `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`);
    }
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown>
  {
    const response = await this.fetchRequest(new URL(path, this.baseUrl), {
      method,
      headers: this.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new ProviderStorageError(`Previous catalog answered ${String(response.status)}`);
    return response.json();
  }

  async open(): Promise<string>
  {
    const pit = PitSchema.parse(
      await this.request("POST", `${this.alias}/_pit?keep_alive=5m&allow_partial_search_results=false`),
    );
    this.pits.set(pit.id, pit.id);
    return pit.id;
  }

  async page(
    view: string,
    cursor: string | null,
    size: number,
    recommendedOnly = false,
  ): Promise<ProviderCatalogPage>
  {
    const after: unknown = cursor === null ? undefined : JSON.parse(cursor);
    const result = SearchSchema.parse(
      await this.request("POST", "_search?allow_partial_search_results=false", {
        size,
        sort: [{ providerId: "asc" }],
        query: recommendedOnly
          ? {
            nested: {
              path: "communityRecommendations",
              query: { exists: { field: "communityRecommendations.origin.system" } },
            },
          }
          : { match_all: {} },
        pit: { id: this.pits.get(view) ?? view, keep_alive: "5m" },
        ...(after === undefined ? {} : { search_after: after }),
      }),
    );
    if (result.pit_id !== undefined) this.pits.set(view, result.pit_id);
    const providers = result.hits.hits.map((hit) =>
    {
      const provider = readProviderDocument(hit._source);
      if (provider.providerId !== hit._id)
      {
        throw new ProviderStorageError("Previous Provider identity is invalid");
      }
      return provider;
    });
    const last = result.hits.hits.at(-1);
    return { providers, cursor: last === undefined ? null : JSON.stringify(last.sort) };
  }

  async close(view: string): Promise<void>
  {
    await this.request("DELETE", "_pit", { id: this.pits.get(view) ?? view });
    this.pits.delete(view);
  }
}
