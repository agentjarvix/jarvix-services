import {
  listValue,
  nullableText,
  numberValue,
  objectValue,
  type OvertureAsset,
  OvertureImportError,
  type OvertureParquetFile,
  OvertureReader,
  textValue,
} from "@agentjarvix/sdk/overture";
import { parse } from "csv-parse/sync";
import { XMLParser } from "fast-xml-parser";
import {
  type ParquetQueryFilter,
  parquetReadObjects,
  type ParquetRow,
  type RowGroup,
  rowIndex,
} from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { createHash } from "node:crypto";
import {
  type IOvertureSource,
  type OvertureBatch,
  type OvertureBoundary,
  type OvertureChange,
  type OvertureChangeBatch,
  type OvertureCursor,
  type OvertureFootprint,
  type OvertureGroupCursor,
  type OvertureLookupBatch,
  type OverturePlace,
  type OverturePublication,
  type OvertureTaxonomy,
} from "../../application/overture/overture-source-contract.ts";
import { parseOverturePlace } from "./overture-source-values.ts";

type OvertureReadOperation<Value> = () => Promise<Value>;

/** A row group is cached after its spatial filter, so a city's group holds only the rows near that city. */
const maximumCachedGroups = 8;

interface IndexedOvertureRow
{
  readonly index: number;
  readonly row: unknown;
}

interface OvertureStacLink
{
  readonly href: string;
  readonly rel: string;
}

type ReleaseOvertureRead = () => void;

export interface PreparedOverturePlaces
{
  readonly publication: OverturePublication;
  readonly files: readonly OvertureParquetFile[];
}

const projectedColumns = [
  "id",
  "geometry",
  "names",
  "taxonomy",
  "phones",
  "emails",
  "websites",
  "socials",
  "addresses",
  "confidence",
  "operating_status",
  "sources",
];

function links(value: unknown): readonly OvertureStacLink[]
{
  return listValue(objectValue(value)["links"]).map((entry) =>
  {
    const link = objectValue(entry);
    return { href: textValue(link["href"]), rel: textValue(link["rel"]) };
  });
}

function overlaps(first: readonly number[], second: readonly number[]): boolean
{
  return (first[0] ?? Infinity) <= (second[2] ?? -Infinity)
    && (first[2] ?? -Infinity) >= (second[0] ?? Infinity)
    && (first[1] ?? Infinity) <= (second[3] ?? -Infinity)
    && (first[3] ?? -Infinity) >= (second[1] ?? Infinity);
}

function groupOverlaps(group: RowGroup, boundary: Pick<OvertureBoundary, "bbox"> | null): boolean
{
  if (boundary === null) return true;
  const statistic = (name: string, maximum: boolean): number | null =>
  {
    const column = group.columns.find((entry) =>
      entry.meta_data?.path_in_schema.join(".") === `bbox.${name}`
    );
    const value = maximum
      ? column?.meta_data?.statistics?.max_value
      : column?.meta_data?.statistics?.min_value;
    return typeof value === "number" ? value : null;
  };
  const values = [
    statistic("xmin", false),
    statistic("ymin", false),
    statistic("xmax", true),
    statistic("ymax", true),
  ];
  if (values.some((value) => value === null)) return true;
  return overlaps(values.map((value) => value ?? 0), boundary.bbox);
}

/** Reads the Places theme of an Overture release: its taxonomy, changelog, publication and places. */
export class OvertureSource extends OvertureReader implements IOvertureSource
{
  private readTail: Promise<void> = Promise.resolve();
  /** The most recently read row groups with the rows that matched their spatial filter, so consecutive batches read a group once. */
  private readonly cachedGroups = new Map<string, readonly IndexedOvertureRow[]>();

  private async exclusiveRead<Value>(
    operation: OvertureReadOperation<Value>,
    signal?: AbortSignal,
  ): Promise<Value>
  {
    signal?.throwIfAborted();
    const previous = this.readTail;
    let release!: ReleaseOvertureRead;
    // Promise executors run synchronously before this admission returns.
    this.readTail = new Promise<void>((resolve) =>
    {
      release = resolve;
    });
    let abort: (() => void) | undefined;
    try
    {
      if (signal === undefined) await previous;
      else
      {
        await Promise.race([
          previous,
          new Promise<never>((_resolve, reject) =>
          {
            abort = () =>
              reject(signal.reason instanceof Error ? signal.reason : new Error("Overture read aborted"));
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted)
            {
              abort();
            }
          }),
        ]);
      }
    }
    catch (error)
    {
      void previous.then(release, release);
      throw error;
    }
    finally
    {
      if (signal !== undefined && abort !== undefined) signal.removeEventListener("abort", abort);
    }
    try
    {
      return await operation();
    }
    finally
    {
      release();
    }
  }

  private async taxonomy(signal?: AbortSignal): Promise<OvertureTaxonomy>
  {
    // The official canonical vocabulary has its own version, independent of monthly data publications.
    const explorerUrl = "https://docs.overturemaps.org/guides/places/taxonomy-explorer/";
    const explorer = await (await this.request(explorerUrl, { signal: signal ?? null })).text();
    // The page links its versioned CSV, relative or absolute (the official one is served from the labs host).
    const links = new Set(
      [...explorer.matchAll(
        /href\s*=\s*["']?((?:https:\/\/[^\s"'<>]+)?\/taxonomy\/(\d{4}-\d{2}-\d{2}\.\d+)\/taxonomy\.csv)(?=["'\s>])/gu,
      )]
        .flatMap((match) =>
          match[1] === undefined || match[2] === undefined ? [] : [`${match[2]} ${match[1]}`]
        ),
    );
    const [link] = links;
    if (links.size !== 1 || link === undefined)
    {
      throw new OvertureImportError("OVERTURE_TAXONOMY_BINDING_INVALID");
    }
    const [version = "", path = ""] = link.split(" ");
    const response = await this.request(new URL(path, explorerUrl).href, { signal: signal ?? null });
    const text = await response.text();
    const records: unknown = parse(text, { columns: true, skip_empty_lines: true });
    const entries = listValue(records).map((record) =>
    {
      const row = objectValue(record);
      return {
        code: textValue(row["primary"]),
        label: textValue(row["displayName"]),
        hierarchy: textValue(row["taxonomy"]).split(" > "),
      };
    });
    if (entries.length === 0 || new Set(entries.map((entry) => entry.code)).size !== entries.length)
    {
      throw new OvertureImportError("OVERTURE_TAXONOMY_INVALID");
    }
    return { version, entries, contentHash: createHash("sha256").update(text).digest("hex") };
  }
  private async changelog(release: string, signal?: AbortSignal): Promise<readonly OvertureAsset[]>
  {
    const assets: OvertureAsset[] = [];
    const prefix = `changelog/${release}/theme=places/type=place/`;
    let continuation: string | null = null;
    for (;;)
    {
      const url = new URL("https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/");
      url.searchParams.set("list-type", "2");
      url.searchParams.set("prefix", prefix);
      if (continuation !== null) url.searchParams.set("continuation-token", continuation);
      let response: Response;
      try
      {
        response = await this.request(url.href, { signal: signal ?? null });
      }
      catch (error)
      {
        if (error instanceof OvertureImportError && error.code === "OVERTURE_HTTP_404") return [];
        throw error;
      }
      const parsed: unknown = new XMLParser({
        parseTagValue: false,
        isArray: (name: string) => name === "Contents",
      }).parse(await response.text());
      const listing = objectValue(objectValue(parsed)["ListBucketResult"]);
      for (const item of listing["Contents"] === undefined ? [] : listValue(listing["Contents"]))
      {
        const key = textValue(objectValue(item)["Key"]);
        if (!key.endsWith(".parquet")) continue;
        if (!/^change_type=(added|removed|data_changed|unchanged)\//u.test(key.slice(prefix.length)))
        {
          throw new OvertureImportError("OVERTURE_CHANGELOG_PARTITION_INVALID");
        }
        assets.push(await this.asset(new URL(key, url).href, null, signal));
      }
      if (listing["IsTruncated"] === "false") break;
      if (listing["IsTruncated"] !== "true")
      {
        throw new OvertureImportError("OVERTURE_CHANGELOG_LIST_INCOMPLETE");
      }
      const next = nullableText(listing["NextContinuationToken"]);
      if (next === null || next === continuation)
      {
        throw new OvertureImportError("OVERTURE_CHANGELOG_CURSOR_INVALID");
      }
      continuation = next;
    }
    const kinds = ["added", "removed", "data_changed", "unchanged"];
    if (!kinds.every((kind) => assets.some((asset) => asset.url.includes(`/change_type=${kind}/`))))
    {
      return [];
    }
    return assets.sort((first, second) => first.url.localeCompare(second.url));
  }

  async publication(catalogUrl: string, release: string, signal?: AbortSignal): Promise<OverturePublication>
  {
    const root = await this.json(catalogUrl, signal);
    const selected = links(root).find((link) =>
      link.rel === "child" && new URL(link.href).pathname.split("/")[1] === release
    );
    if (selected === undefined) throw new OvertureImportError("OVERTURE_RELEASE_UNAVAILABLE");
    const catalog = await this.json(selected.href, signal);
    if (objectValue(catalog)["release:version"] !== release)
    {
      throw new OvertureImportError("OVERTURE_PUBLICATION_MISMATCH");
    }
    const theme = links(catalog).find((link) =>
      link.rel === "child" && link.href.endsWith("/places/catalog.json")
    );
    if (theme === undefined) throw new OvertureImportError("OVERTURE_PLACES_MISSING");
    const place = links(await this.json(theme.href, signal)).find((link) =>
      link.rel === "child" && link.href.endsWith("/place/collection.json")
    );
    if (place === undefined) throw new OvertureImportError("OVERTURE_PLACE_COLLECTION_MISSING");
    const items = links(await this.json(place.href, signal)).filter((link) => link.rel === "item");
    if (items.length === 0) throw new OvertureImportError("OVERTURE_ASSETS_MISSING");
    const assets: OvertureAsset[] = [];
    for (const link of items)
    {
      const item = objectValue(await this.json(link.href, signal));
      const bbox = listValue(item["bbox"]).map(numberValue);
      if (bbox.length !== 4) throw new OvertureImportError("OVERTURE_ASSET_BBOX_INVALID");
      const aws = objectValue(objectValue(item["assets"])["aws"]);
      const asset = await this.asset(textValue(aws["href"]), [
        bbox[0] ?? 0,
        bbox[1] ?? 0,
        bbox[2] ?? 0,
        bbox[3] ?? 0,
      ], signal);
      if (asset.size !== aws["file:size"]) throw new OvertureImportError("OVERTURE_ASSET_SIZE_CHANGED");
      assets.push(asset);
    }
    const previous = links(catalog).find((link) => link.rel === "prev");
    return {
      release,
      previousRelease: previous === undefined ? null : new URL(previous.href).pathname.split("/")[1] ?? null,
      assets,
      taxonomy: await this.taxonomy(signal),
      changelog: await this.changelog(release, signal),
    };
  }
  /** Read a row group once, with the rows that match the spatial filter and their positions in the file. */
  private async groupRows(
    parsed: OvertureParquetFile,
    groupIndex: number,
    groupStart: number,
    groupEnd: number,
    boundaries: readonly Pick<OvertureBoundary, "bbox">[],
  ): Promise<readonly IndexedOvertureRow[]>
  {
    const key = JSON.stringify([
      parsed.asset.url,
      parsed.asset.etag,
      groupIndex,
      boundaries.map((value) => value.bbox),
    ]);
    const cached = this.cachedGroups.get(key);
    if (cached !== undefined)
    {
      this.cachedGroups.delete(key);
      this.cachedGroups.set(key, cached);
      return cached;
    }
    const rows: readonly ParquetRow[] = await parquetReadObjects({
      file: parsed.file,
      metadata: parsed.metadata,
      compressors,
      columns: projectedColumns.filter((column) =>
        parsed.columns.some((value) => value.element.name === column)
      ),
      rowStart: groupStart,
      rowEnd: groupEnd,
      filter: this.filter(boundaries, null),
      includeRowIndex: true,
    });
    const indexed = rows.map((row): IndexedOvertureRow =>
    {
      const index = row[rowIndex];
      if (index === undefined) throw new OvertureImportError("OVERTURE_ROW_INDEX_MISSING");
      return { index, row };
    });
    this.cachedGroups.set(key, indexed);
    while (this.cachedGroups.size > maximumCachedGroups)
    {
      const oldest = this.cachedGroups.keys().next();
      if (oldest.done === true) break;
      this.cachedGroups.delete(oldest.value);
    }
    return indexed;
  }
  private validateColumns(parsed: OvertureParquetFile, spatial: boolean, change: boolean): void
  {
    const requiredColumns = change ? ["id"] : ["id", "geometry"];
    if (spatial) requiredColumns.push("bbox");
    const checkedColumns = [...requiredColumns, ...(change ? [] : ["names", "taxonomy"])];
    for (const name of checkedColumns)
    {
      const column = parsed.columns.find((value) => value.element.name === name);
      if (column === undefined)
      {
        if (requiredColumns.includes(name))
        {
          throw new OvertureImportError(`OVERTURE_REQUIRED_COLUMN_MISSING:${name}`);
        }
        continue;
      }
      if (
        name === "id" && column.element.logical_type?.type !== "STRING"
          && column.element.converted_type !== "UTF8"
        || name === "geometry" && column.element.logical_type?.type !== "GEOMETRY"
      )
      {
        throw new OvertureImportError(`OVERTURE_REQUIRED_COLUMN_UNSUPPORTED:${name}`);
      }
      if (
        (name === "names" || name === "taxonomy")
        && column.element.logical_type?.type !== "JSON" && column.element.converted_type !== "JSON"
        && (column.element.type !== undefined || column.children.length === 0
          || column.element.logical_type !== undefined || column.element.converted_type !== undefined)
      )
      {
        throw new OvertureImportError(`OVERTURE_OPTIONAL_COLUMN_UNSUPPORTED:${name}`);
      }
      const requiredMembers = name === "bbox" ? ["xmin", "xmax", "ymin", "ymax"] : [];
      if (
        requiredMembers.length > 0
        && column.element.logical_type?.type !== "JSON" && column.element.converted_type !== "JSON"
        && !requiredMembers.every((member) => column.children.some((value) => value.element.name === member))
      )
      {
        throw new OvertureImportError(`OVERTURE_REQUIRED_COLUMN_UNSUPPORTED:${name}`);
      }
    }
  }

  /** Pin each file and its row-group metadata under the caller's cancellation signal. */
  async preparePlaces(
    catalogUrl: string,
    release: string,
    signal?: AbortSignal,
  ): Promise<PreparedOverturePlaces>
  {
    const publication = await this.publication(catalogUrl, release, signal);
    const files: OvertureParquetFile[] = [];
    for (const asset of publication.assets)
    {
      signal?.throwIfAborted();
      const file = await this.parquet(asset, signal);
      this.validateColumns(file, true, false);
      files.push(file);
    }
    return { publication, files };
  }

  async *placesInBoundary(
    prepared: PreparedOverturePlaces,
    boundary: OvertureBoundary,
    signal: AbortSignal,
  ): AsyncGenerator<readonly OverturePlace[]>
  {
    for (const parsed of prepared.files)
    {
      signal.throwIfAborted();
      if (parsed.asset.bbox !== null && !overlaps(parsed.asset.bbox, boundary.bbox)) continue;
      let rowStart = 0;
      for (const group of parsed.metadata.row_groups)
      {
        signal.throwIfAborted();
        const rowEnd = rowStart + Number(group.num_rows);
        if (!Number.isSafeInteger(rowEnd)) throw new OvertureImportError("OVERTURE_ROW_COUNT_INVALID");
        if (groupOverlaps(group, boundary))
        {
          const rows: readonly unknown[] = await parquetReadObjects({
            file: this.parquetFile(parsed.asset, signal),
            metadata: parsed.metadata,
            compressors,
            columns: projectedColumns.filter((column) =>
              parsed.columns.some((value) => value.element.name === column)
            ),
            rowStart,
            rowEnd,
            filter: this.filter([boundary], null),
          });
          signal.throwIfAborted();
          yield rows.map(parseOverturePlace);
        }
        rowStart = rowEnd;
      }
    }
  }
  private async read(
    assets: readonly OvertureAsset[],
    cursor: OvertureCursor,
    limit: number,
    boundary: OvertureFootprint | null,
    ids: readonly string[] | null,
    change: boolean,
    signal?: AbortSignal,
  ): Promise<OvertureBatch | OvertureChangeBatch>
  {
    if (
      !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(cursor.asset)
      || !Number.isSafeInteger(cursor.row)
      || cursor.asset < 0 || cursor.row < 0
    ) throw new OvertureImportError("OVERTURE_CURSOR_INVALID");
    const boundaries = boundary === null ? [] : "bbox" in boundary ? [boundary] : boundary;
    for (let assetIndex = cursor.asset; assetIndex < assets.length; assetIndex++)
    {
      signal?.throwIfAborted();
      const asset = assets[assetIndex];
      if (asset === undefined) throw new OvertureImportError("OVERTURE_ASSET_MISSING");
      if (
        boundaries.length > 0 && asset.bbox !== null
        && !boundaries.some((region) => overlaps(asset.bbox ?? [], region.bbox))
      ) continue;
      const parsed = await this.parquet(asset, signal);
      this.validateColumns(parsed, boundaries.length > 0, change);
      let start = 0;
      const initialRow = assetIndex === cursor.asset ? cursor.row : 0;
      for (const [groupIndex, group] of parsed.metadata.row_groups.entries())
      {
        signal?.throwIfAborted();
        const end = start + Number(group.num_rows);
        if (!Number.isSafeInteger(end)) throw new OvertureImportError("OVERTURE_ROW_COUNT_INVALID");
        const rowStart = Math.max(start, initialRow);
        if (
          rowStart >= end
          || (boundaries.length > 0 && !boundaries.some((region) => groupOverlaps(group, region)))
        )
        {
          start = end;
          continue;
        }
        // Changelog checkpoints cover complete ID/bbox groups; snapshot batches retain their row budget.
        const rowEnd = change ? end : Math.min(end, rowStart + Math.min(limit, 1000));
        try
        {
          const rows: readonly unknown[] = change || ids !== null
            ? await parquetReadObjects({
              file: parsed.file,
              metadata: parsed.metadata,
              compressors,
              columns: (change ? ["id", "bbox"] : projectedColumns).filter((column) =>
                parsed.columns.some((value) => value.element.name === column)
              ),
              rowStart,
              rowEnd,
              filter: this.filter(boundaries, ids),
            })
            : (await this.groupRows(parsed, groupIndex, start, end, boundaries))
              .filter((entry) => entry.index >= rowStart && entry.index < rowEnd)
              .map((entry) => entry.row);
          signal?.throwIfAborted();
          const next = rowEnd < Number(parsed.metadata.num_rows)
            ? { asset: assetIndex, row: rowEnd }
            : assetIndex + 1 < assets.length
            ? { asset: assetIndex + 1, row: 0 }
            : null;
          if (change)
          {
            const match = asset.url.match(/change_type=(added|removed|data_changed|unchanged)\//u)?.[1];
            if (match !== "added" && match !== "removed" && match !== "data_changed" && match !== "unchanged")
            {
              throw new OvertureImportError("OVERTURE_CHANGELOG_KIND_INVALID");
            }
            return {
              changes: rows.map((row): OvertureChange => ({
                id: textValue(objectValue(row)["id"]),
                kind: match,
              })),
              cursor: next,
            };
          }
          return { places: rows.map(parseOverturePlace), cursor: next, scanned: rowEnd - rowStart };
        }
        catch (error)
        {
          signal?.throwIfAborted();
          if (error instanceof OvertureImportError) throw error;
          throw new OvertureImportError("OVERTURE_PARQUET_DECODE_FAILED");
        }
      }
      if (start !== Number(parsed.metadata.num_rows) || initialRow > start)
      {
        throw new OvertureImportError("OVERTURE_ROW_GROUPS_INCOMPLETE");
      }
    }
    return change ? { changes: [], cursor: null } : { places: [], cursor: null, scanned: 0 };
  }
  private filter(
    boundaries: readonly Pick<OvertureBoundary, "bbox">[],
    ids: readonly string[] | null,
  ): ParquetQueryFilter
  {
    const spatial: ParquetQueryFilter = boundaries.length === 0 ? {} : {
      $or: boundaries.map((boundary) => ({
        "bbox.xmin": { $lte: boundary.bbox[2] },
        "bbox.xmax": { $gte: boundary.bbox[0] },
        "bbox.ymin": { $lte: boundary.bbox[3] },
        "bbox.ymax": { $gte: boundary.bbox[1] },
      })),
    };
    return ids === null ? spatial : { $and: [spatial, { id: { $in: [...ids] } }] };
  }
  async lookupGroup(
    assets: readonly OvertureAsset[],
    cursor: OvertureGroupCursor,
    ids: readonly string[],
  ): Promise<OvertureLookupBatch>
  {
    return this.exclusiveRead(async () =>
    {
      if (
        !Number.isSafeInteger(cursor.asset) || cursor.asset < 0
        || !Number.isSafeInteger(cursor.group) || cursor.group < 0
      )
      {
        throw new OvertureImportError("OVERTURE_CURSOR_INVALID");
      }
      const requested = new Set(ids);
      for (let assetIndex = cursor.asset; assetIndex < assets.length; assetIndex++)
      {
        const asset = assets[assetIndex];
        if (asset === undefined) throw new OvertureImportError("OVERTURE_ASSET_MISSING");
        const parsed = await this.parquet(asset);
        this.validateColumns(parsed, false, false);
        const groupIndex = assetIndex === cursor.asset ? cursor.group : 0;
        if (groupIndex > parsed.metadata.row_groups.length)
        {
          throw new OvertureImportError("OVERTURE_CURSOR_INVALID");
        }
        const group = parsed.metadata.row_groups[groupIndex];
        if (group === undefined) continue;
        const rowStart = parsed.metadata.row_groups.slice(0, groupIndex)
          .reduce((count, previous) => count + Number(previous.num_rows), 0);
        const count = Number(group.num_rows);
        const rowEnd = rowStart + count;
        if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(rowEnd))
        {
          throw new OvertureImportError("OVERTURE_ROW_COUNT_INVALID");
        }
        try
        {
          const rows: readonly unknown[] = await parquetReadObjects({
            file: parsed.file,
            metadata: parsed.metadata,
            compressors,
            columns: ["id"],
            rowStart,
            rowEnd,
          });
          if (rows.length !== count) throw new OvertureImportError("OVERTURE_ROW_GROUPS_INCOMPLETE");
          const matched = new Set<string>();
          for (const row of rows)
          {
            const id = textValue(objectValue(row)["id"]);
            if (!requested.has(id)) continue;
            if (matched.has(id)) throw new OvertureImportError("OVERTURE_ID_LOOKUP_INCONSISTENT");
            matched.add(id);
          }
          const fullRows: readonly unknown[] = matched.size === 0 ? [] : await parquetReadObjects({
            file: parsed.file,
            metadata: parsed.metadata,
            compressors,
            columns: projectedColumns.filter((column) =>
              parsed.columns.some((value) => value.element.name === column)
            ),
            rowStart,
            rowEnd,
            filter: { id: { $in: [...matched] } },
          });
          const places = fullRows.map(parseOverturePlace);
          if (places.length !== matched.size || places.some((place) => !matched.delete(place.id)))
          {
            throw new OvertureImportError("OVERTURE_ID_LOOKUP_INCONSISTENT");
          }
          const next = groupIndex + 1 < parsed.metadata.row_groups.length
            ? { asset: assetIndex, group: groupIndex + 1 }
            : assetIndex + 1 < assets.length
            ? { asset: assetIndex + 1, group: 0 }
            : null;
          return { places, cursor: next, scanned: count };
        }
        catch (error)
        {
          if (error instanceof OvertureImportError) throw error;
          throw new OvertureImportError("OVERTURE_PARQUET_DECODE_FAILED");
        }
      }
      return { places: [], cursor: null, scanned: 0 };
    });
  }
  async batch(
    assets: readonly OvertureAsset[],
    cursor: OvertureCursor,
    limit: number,
    boundary: OvertureFootprint | null,
    ids: readonly string[] | null,
    signal?: AbortSignal,
  ): Promise<OvertureBatch>
  {
    const result = await this.exclusiveRead(
      () => this.read(assets, cursor, limit, boundary, ids, false, signal),
      signal,
    );
    if (!("places" in result)) throw new OvertureImportError("OVERTURE_BATCH_INVALID");
    return result;
  }
  async changes(
    assets: readonly OvertureAsset[],
    cursor: OvertureCursor,
    limit: number,
    boundary: OvertureFootprint,
  ): Promise<OvertureChangeBatch>
  {
    const result = await this.exclusiveRead(() => this.read(assets, cursor, limit, boundary, null, true));
    if (!("changes" in result)) throw new OvertureImportError("OVERTURE_CHANGE_BATCH_INVALID");
    return result;
  }
}
