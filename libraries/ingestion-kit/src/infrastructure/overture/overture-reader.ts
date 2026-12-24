import {
  type AsyncBuffer,
  type FileMetaData,
  parquetMetadataAsync,
  parquetSchema,
  type SchemaTree,
} from "hyparquet";
import {
  compareOvertureReleases,
  type OvertureAsset,
  OvertureImportError,
} from "../../application/overture/overture-reader-contract.ts";
import { listValue, objectValue, textValue } from "./overture-values.ts";

/** A footer is cached per file, so consecutive reads of one file do not fetch it again. */
const maximumCachedFooters = 4;

interface OvertureStacLink
{
  readonly href: string;
  readonly rel: string;
}

export interface OvertureParquetFile
{
  readonly asset: OvertureAsset;
  readonly file: AsyncBuffer;
  readonly metadata: FileMetaData;
  readonly columns: readonly SchemaTree[];
}

function links(value: unknown): readonly OvertureStacLink[]
{
  return listValue(objectValue(value)["links"]).map((entry) =>
  {
    const link = objectValue(entry);
    return { href: textValue(link["href"]), rel: textValue(link["rel"]) };
  });
}

/** Reads Overture's public catalog and Parquet files, one read at a time, with every request pinned to its ETag. */
export class OvertureReader
{
  /** The footers of the most recently read files; a file handle is rebuilt per read because it carries that read's signal. */
  private readonly cachedFooters = new Map<string, Omit<OvertureParquetFile, "file">>();
  constructor(private readonly fetchRequest: typeof fetch = fetch)
  {}

  protected async request(url: string, options: RequestInit = {}): Promise<Response>
  {
    try
    {
      const timeout = AbortSignal.timeout(60000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const response = await this.fetchRequest(url, { ...options, signal });
      if (!response.ok)
      {
        throw new OvertureImportError(
          `OVERTURE_HTTP_${String(response.status)}`,
          response.status === 429 || response.status >= 500,
        );
      }
      return response;
    }
    catch (error)
    {
      options.signal?.throwIfAborted();
      if (error instanceof OvertureImportError) throw error;
      throw new OvertureImportError("OVERTURE_SOURCE_UNAVAILABLE", true);
    }
  }
  protected async json(url: string, signal?: AbortSignal): Promise<unknown>
  {
    const response = await this.request(url, { signal: signal ?? null });
    try
    {
      return await response.json();
    }
    catch
    {
      throw new OvertureImportError("OVERTURE_JSON_INVALID");
    }
  }
  async releases(catalogUrl: string, signal?: AbortSignal): Promise<readonly string[]>
  {
    const root = await this.json(catalogUrl, signal);
    const releases = links(root).filter((link) => link.rel === "child").map((link) =>
      textValue(objectValue(root)["latest"]) === new URL(link.href).pathname.split("/")[1]
        ? textValue(objectValue(root)["latest"])
        : new URL(link.href).pathname.split("/")[1]
    );
    if (releases.some((release) => release === undefined || !/^\d{4}-\d{2}-\d{2}\.\d+$/u.test(release)))
    {
      throw new OvertureImportError("OVERTURE_RELEASE_INVALID");
    }
    return releases.filter((release) => release !== undefined).sort(compareOvertureReleases);
  }
  protected async asset(
    url: string,
    bbox: OvertureAsset["bbox"],
    signal?: AbortSignal,
  ): Promise<OvertureAsset>
  {
    const response = await this.request(url, { method: "HEAD", signal: signal ?? null });
    const size = Number(response.headers.get("content-length"));
    const etag = response.headers.get("etag");
    if (!Number.isSafeInteger(size) || size <= 8 || etag === null || etag.startsWith("W/"))
    {
      throw new OvertureImportError("OVERTURE_ASSET_IDENTITY_INVALID");
    }
    return { url, size, etag, bbox };
  }
  protected parquetFile(asset: OvertureAsset, signal?: AbortSignal): AsyncBuffer
  {
    return {
      byteLength: asset.size,
      slice: async (start: number, end = asset.size): Promise<ArrayBuffer> =>
      {
        if (
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > asset.size
          || end <= start
        )
        {
          throw new OvertureImportError("OVERTURE_RANGE_INVALID");
        }
        const response = await this.request(asset.url, {
          signal: signal ?? null,
          headers: { range: `bytes=${String(start)}-${String(end - 1)}`, "if-match": asset.etag },
        });
        if (
          response.status !== 206 || response.headers.get("etag") !== asset.etag
          || response.headers.get("content-range")
            !== `bytes ${String(start)}-${String(end - 1)}/${String(asset.size)}`
        )
        {
          throw new OvertureImportError("OVERTURE_RANGE_IDENTITY_CHANGED");
        }
        let buffer: ArrayBuffer;
        try
        {
          buffer = await response.arrayBuffer();
        }
        catch (cause)
        {
          // A body that dies mid-read is the source being unavailable, not a Parquet file that cannot be read.
          signal?.throwIfAborted();
          const unavailable = new OvertureImportError("OVERTURE_SOURCE_UNAVAILABLE", true);
          unavailable.cause = cause;
          throw unavailable;
        }
        if (buffer.byteLength !== end - start)
        {
          throw new OvertureImportError("OVERTURE_RANGE_TRUNCATED", true);
        }
        return buffer;
      },
    };
  }

  protected async parquet(asset: OvertureAsset, signal?: AbortSignal): Promise<OvertureParquetFile>
  {
    const key = `${asset.url}|${asset.etag}`;
    const cached = this.cachedFooters.get(key);
    if (cached !== undefined)
    {
      this.cachedFooters.delete(key);
      this.cachedFooters.set(key, cached);
      return { ...cached, file: this.parquetFile(asset, signal) };
    }
    const file = this.parquetFile(asset, signal);
    try
    {
      const metadata = await parquetMetadataAsync(file);
      const rows = metadata.row_groups.reduce((count, group) => count + Number(group.num_rows), 0);
      if (!Number.isSafeInteger(rows) || rows !== Number(metadata.num_rows) || rows < 0)
      {
        throw new OvertureImportError("OVERTURE_ROW_GROUPS_INCOMPLETE");
      }
      const footer = { asset, metadata, columns: parquetSchema(metadata).children };
      this.cachedFooters.set(key, footer);
      while (this.cachedFooters.size > maximumCachedFooters)
      {
        const oldest = this.cachedFooters.keys().next();
        if (oldest.done === true) break;
        this.cachedFooters.delete(oldest.value);
      }
      return { ...footer, file };
    }
    catch (error)
    {
      signal?.throwIfAborted();
      if (error instanceof OvertureImportError) throw error;
      throw new OvertureImportError("OVERTURE_PARQUET_UNSUPPORTED_OR_INVALID");
    }
  }
}
