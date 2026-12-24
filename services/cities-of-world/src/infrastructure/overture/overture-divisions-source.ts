import { OvertureReader } from "@jarvix/ingestion-kit/overture";
import { OvertureImportError } from "@jarvix/ingestion-kit/overture-contract";
import { listValue, nullableText, objectValue, textValue } from "@jarvix/ingestion-kit/overture-values";
import { XMLParser } from "fast-xml-parser";
import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import type { OvertureLandAreaReference } from "../postgresql/catalog/postgresql-regions.ts";
import {
  type OvertureDivisionRow,
  parseDivisionsExtract,
  readOvertureLandArea,
} from "./divisions-extract.ts";

/** Reads the Divisions theme of an Overture release: its cities, countries and states, and their land areas. */
export class OvertureDivisionsSource extends OvertureReader
{
  private async *divisionAssetUrls(
    release: string,
    type: "division" | "division_area",
    signal?: AbortSignal,
  ): AsyncGenerator<string>
  {
    if (!/^\d{4}-\d{2}-\d{2}\.\d+$/u.test(release)) throw new OvertureImportError("OVERTURE_RELEASE_INVALID");
    const prefix = `release/${release}/theme=divisions/type=${type}/`;
    const bucket = new URL("https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/");
    const listingUrl = new URL(bucket);
    listingUrl.searchParams.set("list-type", "2");
    listingUrl.searchParams.set("prefix", prefix);
    const parser = new XMLParser({ parseTagValue: false, isArray: (name: string) => name === "Contents" });
    const tokens = new Set<string>();
    let fileCount = 0;
    for (;;)
    {
      const parsed: unknown = parser.parse(
        await (await this.request(listingUrl.href, { signal: signal ?? null })).text(),
      );
      const listing = objectValue(objectValue(parsed)["ListBucketResult"]);
      for (const item of listValue(listing["Contents"] ?? []))
      {
        const key = textValue(objectValue(item)["Key"]);
        if (!key.startsWith(prefix) || !key.endsWith(".parquet"))
        {
          throw new OvertureImportError("OVERTURE_DIVISIONS_ASSET_INVALID");
        }
        fileCount += 1;
        yield new URL(key, bucket).href;
      }
      if (listing["IsTruncated"] === "false") break;
      const next = nullableText(listing["NextContinuationToken"]);
      if (listing["IsTruncated"] !== "true" || next === null || tokens.has(next))
      {
        throw new OvertureImportError("OVERTURE_DIVISIONS_LIST_INCOMPLETE");
      }
      tokens.add(next);
      listingUrl.searchParams.set("continuation-token", next);
    }
    if (fileCount === 0) throw new OvertureImportError("OVERTURE_DIVISIONS_ASSETS_MISSING");
  }

  async *divisionRows(release: string, signal?: AbortSignal): AsyncGenerator<OvertureDivisionRow[]>
  {
    for await (const url of this.divisionAssetUrls(release, "division", signal))
    {
      const { file, metadata } = await this.parquet(await this.asset(url, null, signal), signal);
      let rowStart = 0;
      for (const group of metadata.row_groups)
      {
        const rowEnd = rowStart + Number(group.num_rows);
        yield parseDivisionsExtract(
          await parquetReadObjects({
            file,
            metadata,
            compressors,
            columns: ["id", "subtype", "country", "region", "parent_division_id", "names", "sources"],
            rowStart,
            rowEnd,
          }),
        );
        rowStart = rowEnd;
      }
    }
  }

  async *divisionLandAreas(release: string, signal?: AbortSignal): AsyncGenerator<OvertureLandAreaReference[]>
  {
    for await (const url of this.divisionAssetUrls(release, "division_area", signal))
    {
      const { file, metadata } = await this.parquet(await this.asset(url, null, signal), signal);
      let rowStart = 0;
      for (const group of metadata.row_groups)
      {
        const rowEnd = rowStart + Number(group.num_rows);
        const rows = await parquetReadObjects({
          file,
          metadata,
          compressors,
          parsers: { geometryFromBytes: (bytes) => bytes, geographyFromBytes: (bytes) => bytes },
          columns: ["division_id", "is_land", "subtype", "region", "geometry"],
          rowStart,
          rowEnd,
        });
        for (let offset = 0; offset < rows.length; offset += 100)
        {
          yield rows.slice(offset, offset + 100).flatMap((row) =>
          {
            const area = readOvertureLandArea(row, row["geometry"]);
            return area === null ? [] : [area];
          });
        }
        rowStart = rowEnd;
      }
    }
  }
}
