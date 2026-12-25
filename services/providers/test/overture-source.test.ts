import type { OvertureAsset } from "@agentjarvix/sdk/overture";
import { parquetMetadataAsync, type SchemaElement } from "hyparquet";
import { type ColumnSource, parquetWriteBuffer } from "hyparquet-writer";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  OvertureBatch,
  OvertureBoundary,
  OvertureCursor,
  OverturePublication,
} from "../src/application/overture/overture-source-contract.ts";
import { parseOverturePlace } from "../src/infrastructure/overture/overture-source-values.ts";
import { OvertureSource } from "../src/infrastructure/overture/overture-source.ts";
import {
  fixtureBoundary,
  fixturePlace,
  overtureFixtureTaxonomyVersion,
  type OvertureSourceFixture,
  startOvertureSourceFixture,
} from "./support/overture-source-fixture.ts";

let fixture: OvertureSourceFixture;

let source: OvertureSource;

let publication: OverturePublication;

interface NativeSchemaFixture
{
  readonly source: OvertureSource;
  readonly asset: OvertureAsset;
}

const requiredSchemaColumns: readonly ColumnSource[] = [
  { name: "id", type: "STRING", data: ["schema-control"] },
  { name: "geometry", type: "GEOMETRY", data: [{ type: "Point", coordinates: [-54.5, -25.5] }] },
  { name: "names", type: "JSON", data: [{ primary: "Schema control" }] },
  { name: "taxonomy", type: "JSON", data: [{ primary: "electrician" }] },
  { name: "bbox", type: "JSON", data: [{ xmin: -54.5, xmax: -54.5, ymin: -25.5, ymax: -25.5 }] },
];

function nativeSchemaFixture(
  columns: readonly ColumnSource[],
  change = false,
  schema?: readonly SchemaElement[],
  rowGroupSize = 3,
): NativeSchemaFixture
{
  const bytes = Buffer.from(
    parquetWriteBuffer({
      columnData: [...columns],
      rowGroupSize,
      ...(schema === undefined ? {} : { schema: [...schema] }),
    }),
  );
  const asset: OvertureAsset = {
    url: change
      ? "https://schema.fixture/change_type=added/part.parquet"
      : "https://schema.fixture/places.parquet",
    size: bytes.length,
    etag: "\"schema-fixture\"",
    bbox: null,
  };
  const source = new OvertureSource((_input, options) =>
  {
    const headers = new Headers(options?.headers);
    expect(headers.get("if-match")).toBe(asset.etag);
    const range = headers.get("range")?.match(/^bytes=(\d+)-(\d+)$/u);
    if (range === undefined || range === null)
    {
      throw new Error("Native schema fixture requires a bounded range");
    }
    const start = Number(range[1]);
    const end = Number(range[2]);
    return Promise.resolve(
      new Response(bytes.subarray(start, end + 1), {
        status: 206,
        headers: {
          etag: asset.etag,
          "content-range": `bytes ${String(start)}-${String(end)}/${String(bytes.length)}`,
        },
      }),
    );
  });
  return { source, asset };
}

beforeAll(async () =>
{
  fixture = await startOvertureSourceFixture();
  fixture.publish("2026-09-23.1", [fixturePlace("first"), fixturePlace("second"), fixturePlace("third")]);
  source = new OvertureSource(fixture.fetchRequest);
  publication = await source.publication("https://stac.overture.fixture/catalog.json", "2026-09-23.1");
});

afterAll(async () => fixture.stop());

describe("Overture STAC and bounded GeoParquet reads", () =>
{
  it("stops a bounded source batch when its execution is canceled", async () =>
  {
    const controller = new AbortController();
    controller.abort(new Error("canceled"));
    const before = fixture.requests.length;
    await expect(source.batch(publication.assets, { asset: 0, row: 0 }, 1, null, null, controller.signal))
      .rejects.toThrow("canceled");
    expect(fixture.requests).toHaveLength(before);
  });

  it("propagates cancellation to a stalled source range request", async () =>
  {
    const controller = new AbortController();
    let entered: () => void = () =>
    {};
    const requested = new Promise<void>((resolve) => entered = resolve);
    const blocked = new OvertureSource((_input, options) =>
    {
      entered();
      return new Promise<Response>((_resolve, reject) =>
      {
        options?.signal?.addEventListener("abort", () => reject(new Error("request aborted")), {
          once: true,
        });
      });
    });
    const pending = blocked.batch(publication.assets, { asset: 0, row: 0 }, 1, null, null, controller.signal);
    await requested;
    controller.abort(new Error("canceled read"));
    await expect(pending).rejects.toThrow("canceled read");
  });

  it("cancels a queued batch without releasing the active read", async () =>
  {
    let entered: () => void = () =>
    {};
    const requested = new Promise<void>((resolve) => entered = resolve);
    const active = new AbortController();
    const queued = new AbortController();
    const blocked = new OvertureSource((_input, options) =>
    {
      entered();
      return new Promise<Response>((_resolve, reject) =>
      {
        options?.signal?.addEventListener("abort", () => reject(new Error("request aborted")), {
          once: true,
        });
      });
    });
    const first = blocked.batch(publication.assets, { asset: 0, row: 0 }, 1, null, null, active.signal);
    await requested;
    const second = blocked.batch(publication.assets, { asset: 0, row: 0 }, 1, null, null, queued.signal);
    queued.abort(new Error("queued canceled"));
    await expect(second).rejects.toThrow("queued canceled");
    active.abort(new Error("active canceled"));
    await expect(first).rejects.toThrow("active canceled");
  });
  it("accepts native nested selector and bbox structures with a decoded Point", async () =>
  {
    const schema: readonly SchemaElement[] = [
      { name: "schema", num_children: 5 },
      { name: "id", type: "BYTE_ARRAY", converted_type: "UTF8" },
      { name: "geometry", type: "BYTE_ARRAY", logical_type: { type: "GEOMETRY" } },
      { name: "names", num_children: 1 },
      { name: "primary", type: "BYTE_ARRAY", converted_type: "UTF8" },
      { name: "taxonomy", num_children: 1 },
      { name: "primary", type: "BYTE_ARRAY", converted_type: "UTF8" },
      { name: "bbox", num_children: 4 },
      ...["xmin", "xmax", "ymin", "ymax"].map((name): SchemaElement => ({ name, type: "DOUBLE" })),
    ];
    const columns: readonly ColumnSource[] = [
      { name: "id", data: ["nested-control"] },
      { name: "geometry", data: [{ type: "Point", coordinates: [-54.5, -25.5] }] },
      { name: "names", data: [{ primary: "Nested control" }] },
      { name: "taxonomy", data: [{ primary: "electrician" }] },
      { name: "bbox", data: [{ xmin: -54.5, xmax: -54.5, ymin: -25.5, ymax: -25.5 }] },
    ];
    const native = nativeSchemaFixture(
      columns,
      false,
      schema.map((element): SchemaElement => ({ ...element, repetition_type: "REQUIRED" })),
    );
    const batch = await native.source.batch(
      [native.asset],
      { asset: 0, row: 0 },
      1,
      fixtureBoundary("4108304"),
      null,
    );
    expect(batch.places[0]?.names).toEqual(["Nested control"]);
    expect(batch.places[0]?.categoryCodes).toEqual(["electrician"]);
    expect(batch.places[0]?.position).toEqual([-54.5, -25.5]);
    const incompleteSchema = schema.filter((element) => element.name !== "xmax").map((
      element,
    ): SchemaElement => ({
      ...element,
      repetition_type: "REQUIRED",
      ...(element.name === "bbox" ? { num_children: 3 } : {}),
    }));
    const incomplete = nativeSchemaFixture(columns, false, incompleteSchema);
    await expect(
      incomplete.source.batch(
        [incomplete.asset],
        { asset: 0, row: 0 },
        1,
        fixtureBoundary("4108304"),
        null,
      ),
    )
      .rejects.toThrow("OVERTURE_REQUIRED_COLUMN_UNSUPPORTED:bbox");
  });
  it.each(["id", "geometry"])(
    "rejects a Places file missing required %s before interpreting rows as empty selection",
    async (missing) =>
    {
      const native = nativeSchemaFixture(requiredSchemaColumns.filter((column) => column.name !== missing));
      await expect(native.source.batch([native.asset], { asset: 0, row: 0 }, 1, null, null))
        .rejects.toThrow(`OVERTURE_REQUIRED_COLUMN_MISSING:${missing}`);
    },
  );
  it.each(["names", "taxonomy"])("accepts a legitimately absent optional %s file column", async (missing) =>
  {
    const native = nativeSchemaFixture(requiredSchemaColumns.filter((column) => column.name !== missing));
    const batch = await native.source.batch([native.asset], { asset: 0, row: 0 }, 1, null, null);
    expect(batch.places).toHaveLength(1);
    expect(missing === "names" ? batch.places[0]?.names : batch.places[0]?.categoryCodes).toEqual([]);
  });
  it.each(["id", "geometry", "names", "taxonomy"])(
    "rejects incompatible %s column encoding even when rows would not be selected",
    async (field) =>
    {
      const native = nativeSchemaFixture(
        requiredSchemaColumns.map((column): ColumnSource =>
          column.name === field
            ? {
              name: column.name,
              type: field === "id" ? "INT32" : "STRING",
              data: [field === "id" ? 123 : "unsupported representation"],
            }
            : column
        ),
      );
      await expect(native.source.batch([native.asset], { asset: 0, row: 0 }, 1, null, null))
        .rejects.toThrow(
          `OVERTURE_${
            field === "names" || field === "taxonomy" ? "OPTIONAL" : "REQUIRED"
          }_COLUMN_UNSUPPORTED:${field}`,
        );
    },
  );
  it("requires spatial columns when bounding Places or changelog reads and requires changelog IDs", async () =>
  {
    const boundary = fixtureBoundary("4108304");
    const places = nativeSchemaFixture(requiredSchemaColumns.filter((column) => column.name !== "bbox"));
    await expect(places.source.batch([places.asset], { asset: 0, row: 0 }, 1, boundary, null))
      .rejects.toThrow("OVERTURE_REQUIRED_COLUMN_MISSING:bbox");
    for (const missing of ["bbox", "id"])
    {
      const change = nativeSchemaFixture(
        requiredSchemaColumns.filter((column) =>
          ["id", "bbox"].includes(column.name) && column.name !== missing
        ),
        true,
      );
      await expect(change.source.changes([change.asset], { asset: 0, row: 0 }, 1, boundary))
        .rejects.toThrow(`OVERTURE_REQUIRED_COLUMN_MISSING:${missing}`);
    }
    const change = nativeSchemaFixture(
      requiredSchemaColumns.filter((column) => ["id", "bbox"].includes(column.name)),
      true,
    );
    expect((await change.source.changes([change.asset], { asset: 0, row: 0 }, 1, boundary)).changes)
      .toEqual([{ id: "schema-control", kind: "added" }]);
  });
  it.each(["added", "removed", "data_changed", "unchanged"])(
    "reads complete changelog groups above 1,000 rows without losing %s IDs in the frozen footprint",
    async (kind) =>
    {
      const ids = Array.from({ length: 2505 }, (_, index) => `changelog-${String(index)}`);
      const longitudes = ids.map((_, index) => [-54.5, -54.2, -53][index % 3]);
      const native = nativeSchemaFixture(
        [
          { name: "id", type: "STRING", data: ids },
          {
            name: "bbox",
            type: "JSON",
            data: longitudes.map((longitude) => ({
              xmin: longitude,
              xmax: longitude,
              ymin: -25.5,
              ymax: -25.5,
            })),
          },
        ],
        true,
        undefined,
        2000,
      );
      const asset: OvertureAsset = {
        ...native.asset,
        url: native.asset.url.replace("change_type=added", `change_type=${kind}`),
      };
      const boundaries = [fixtureBoundary("4108304"), fixtureBoundary("4124053")];
      const first = await native.source.changes([asset], { asset: 0, row: 0 }, 1, boundaries);
      expect(first.cursor).toEqual({ asset: 0, row: 2000 });
      expect(first.changes).toEqual(
        ids.slice(0, 2000).filter((_, index) => index % 3 !== 2).map((
          id,
        ) => ({ id, kind })),
      );
      if (first.cursor === null) throw new Error("Missing second changelog group");
      const last = await native.source.changes([asset], first.cursor, 1000, boundaries);
      expect(last.cursor).toBeNull();
      expect([...first.changes, ...last.changes]).toEqual(
        ids.filter((_, index) => index % 3 !== 2).map((id) => ({ id, kind })),
      );
      // A persisted row cursor from the former sliced reader must still finish the group exactly once.
      const resumed = await native.source.changes([asset], { asset: 0, row: 1000 }, 1, boundaries);
      expect(resumed.cursor).toEqual(first.cursor);
      expect(resumed.changes).toEqual(
        ids.slice(1000, 2000).filter((_, index) => (index + 1000) % 3 !== 2)
          .map((id) => ({ id, kind })),
      );
    },
  );
  it("keeps legitimate null or empty row selectors and optional absent columns distinct from missing file fields", async () =>
  {
    const native = nativeSchemaFixture(requiredSchemaColumns.map((column): ColumnSource => ({
      ...column,
      data: column.name === "names"
        ? [{ primary: "Schema control" }, null, {}]
        : column.name === "taxonomy"
        ? [{ primary: "electrician" }, { primary: "electrician" }, null]
        : [column.data[0], column.data[0], column.data[0]],
    })));
    const batch = await native.source.batch([native.asset], { asset: 0, row: 0 }, 3, null, null);
    expect(batch.places).toHaveLength(3);
    expect(batch.places.map((place) => place.names)).toEqual([["Schema control"], [], []]);
    expect(batch.places.map((place) => place.categoryCodes)).toEqual([["electrician"], ["electrician"], []]);
    expect(batch.places.every((place) => place.phones.length === 0 && place.emails.length === 0)).toBe(true);
    const empty = nativeSchemaFixture(
      requiredSchemaColumns.map((column): ColumnSource => ({ ...column, data: [] })),
    );
    expect(await empty.source.batch([empty.asset], { asset: 0, row: 0 }, 3, null, null)).toEqual({
      places: [],
      cursor: null,
      scanned: 0,
    });
    const optionalAbsentEmpty = nativeSchemaFixture(
      requiredSchemaColumns.filter((column) => column.name !== "taxonomy").map((column): ColumnSource => ({
        ...column,
        data: [],
      })),
    );
    expect(
      await optionalAbsentEmpty.source.batch(
        [optionalAbsentEmpty.asset],
        { asset: 0, row: 0 },
        3,
        null,
        null,
      ),
    )
      .toEqual({ places: [], cursor: null, scanned: 0 });
  });
  it("pins publication, actual taxonomy and whole municipality", async () =>
  {
    expect(await source.releases("https://stac.overture.fixture/catalog.json")).toEqual(["2026-09-23.1"]);
    const boundary = fixtureBoundary("4108304");
    expect(boundary.city).toBe("Foz do Iguaçu");
    expect(boundary.polygons).toHaveLength(1);
    expect(publication.taxonomy.entries.some((entry) => entry.code === "electrician")).toBe(true);
    expect(publication.assets[0]?.etag).toMatch(/^"[a-f0-9]{64}"$/u);
  });
  it("orders numeric revisions consistently with inclusive BACKFILL bounds", async () =>
  {
    fixture.publish("2026-09-23.10", [fixturePlace("revision-ten")]);
    fixture.publish("2026-09-23.2", [fixturePlace("revision-two")]);
    expect(await source.releases("https://stac.overture.fixture/catalog.json")).toEqual([
      "2026-09-23.1",
      "2026-09-23.2",
      "2026-09-23.10",
    ]);
  });
  it("retains a later data publication while resolving the taxonomy the official page links", async () =>
  {
    const control = await startOvertureSourceFixture();
    try
    {
      // The data release is newer than the taxonomy version, and the page links its CSV on another host.
      control.publish("2026-11-18.0", [fixturePlace("november-taxonomy-control")]);
      const reader = new OvertureSource(control.fetchRequest);
      const selected = await reader.publication("https://stac.overture.fixture/catalog.json", "2026-11-18.0");
      expect(selected.release).toBe("2026-11-18.0");
      expect(selected.taxonomy.version).toBe(overtureFixtureTaxonomyVersion);
      expect(selected.taxonomy.contentHash).toMatch(/^[a-f0-9]{64}$/u);
      expect(selected.taxonomy.entries.some((entry) => entry.code === "electrician")).toBe(true);
      expect(control.requests.some((request) => request.includes("/blog/"))).toBe(false);
    }
    finally
    {
      await control.stop();
    }
  });
  it.each([
    ["no CSV link", "<div>Taxonomy explorer</div>"],
    [
      "ambiguous CSV links",
      "<a href=\"/taxonomy/2026-09-23.0/taxonomy.csv\">CSV</a><a href=\"/taxonomy/2026-10-21.0/taxonomy.csv\">CSV</a>",
    ],
  ])("rejects a page with %s without substituting a taxonomy", async (_name, explorer) =>
  {
    const control = await startOvertureSourceFixture();
    try
    {
      control.publish("2026-10-21.0", [fixturePlace("invalid-taxonomy-binding")]);
      const fetchRequest: typeof fetch = (input, options) =>
      {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        return url.pathname === "/guides/places/taxonomy-explorer/"
          ? Promise.resolve(new Response(explorer))
          : control.fetchRequest(input, options);
      };
      await expect(
        new OvertureSource(fetchRequest).publication(
          "https://stac.overture.fixture/catalog.json",
          "2026-10-21.0",
        ),
      ).rejects.toThrow("OVERTURE_TAXONOMY_BINDING_INVALID");
      expect(control.requests.some((request) => request.includes("/taxonomy/"))).toBe(false);
    }
    finally
    {
      await control.stop();
    }
  });
  it("decodes nested facts and point geometry over exact ranges, retaining final partial batches", async () =>
  {
    const first = await source.batch(publication.assets, { asset: 0, row: 0 }, 1, null, null);
    expect(first.places[0]?.position).toEqual([-54.5, -25.5]);
    expect(first.places[0]?.names).toEqual(["Fixture first", "Fixture first alias"]);
    expect(first.cursor).toEqual({ asset: 0, row: 1 });
    const second = await source.batch(
      publication.assets,
      first.cursor ?? { asset: 0, row: 0 },
      20,
      null,
      null,
    );
    expect(second.places.map((place) => place.id)).toEqual(["second"]);
    const third = await source.batch(
      publication.assets,
      second.cursor ?? { asset: 0, row: 0 },
      20,
      null,
      null,
    );
    expect(third.places.map((place) => place.id)).toEqual(["third"]);
    expect(third.cursor).toBeNull();
    expect(
      fixture.requests.filter((request) => request.includes(".parquet") && request.startsWith("GET")).every((
        request,
      ) => request.includes("bytes=")),
    ).toBe(true);
  });
  it("downloads a row group once for the consecutive batches inside it, and its footer once", async () =>
  {
    let downloads = 0;
    const counting = new OvertureSource((input, options) =>
    {
      downloads++;
      return fixture.fetchRequest(input, options);
    });
    const region = { bbox: [-55, -26, -54, -25] as const };
    const signal = new AbortController().signal;
    const ids: string[] = [];
    let cursor: OvertureCursor | null = { asset: 0, row: 0 };
    const downloadsAfter: number[] = [];
    while (cursor !== null)
    {
      const page: OvertureBatch = await counting.batch(publication.assets, cursor, 1, region, null, signal);
      ids.push(...page.places.map((place) => place.id));
      downloadsAfter.push(downloads);
      cursor = page.cursor;
    }
    expect(ids).toEqual(["first", "second", "third"]);
    expect(downloadsAfter.length).toBe(3);
    expect(downloadsAfter[1]).toBe(downloadsAfter[0]);
    // The fixture's row groups hold two rows: the third batch is the first to read the second group.
    expect(downloadsAfter[2]).toBeGreaterThan(downloadsAfter[1] ?? 0);
  });
  it("reads retained IDs outside the region rather than mistaking a moved record for absence", async () =>
  {
    const page = await source.batch(publication.assets, { asset: 0, row: 0 }, 20, null, ["second"]);
    expect(page.places.map((place) => place.id)).toEqual(["second"]);
    const regional = await source.batch(
      publication.assets,
      { asset: 0, row: 0 },
      20,
      fixtureBoundary("4108304"),
      ["second"],
    );
    expect(regional.places.map((place) => place.id)).toEqual(["second"]);
  });
  it("rejects a changed immutable identity and truncation", async () =>
  {
    const asset = publication.assets[0];
    if (asset === undefined) throw new Error("Missing fixture asset");
    const changed = { ...asset, etag: "\"different\"" };
    await expect(
      new OvertureSource(fixture.fetchRequest).batch([changed], { asset: 0, row: 0 }, 1, null, null),
    ).rejects.toThrow("OVERTURE_HTTP_412");
    const truncated = new OvertureSource(async (input, options) =>
    {
      const result = await fixture.fetchRequest(input, options);
      if (result.status !== 206) return result;
      return new Response(new Uint8Array(await result.arrayBuffer()).subarray(0, 4), {
        status: 206,
        headers: result.headers,
      });
    });
    await expect(truncated.batch([asset], { asset: 0, row: 0 }, 1, null, null)).rejects.toThrow(
      "OVERTURE_RANGE_TRUNCATED",
    );
  });
  it("treats a range body that dies mid-read as a retryable source outage, not a corrupt Parquet file", async () =>
  {
    const asset = publication.assets[0];
    if (asset === undefined) throw new Error("Missing fixture asset");
    const interrupted = new OvertureSource(async (input, options) =>
    {
      const response = await fixture.fetchRequest(input, options);
      if (response.status !== 206) return response;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(new TypeError("terminated")),
      });
      return new Response(body, { status: 206, headers: response.headers });
    });
    await expect(interrupted.batch([asset], { asset: 0, row: 0 }, 1, null, null)).rejects.toMatchObject({
      code: "OVERTURE_SOURCE_UNAVAILABLE",
      retryable: true,
    });
  });

  it("fails unsupported geometry and corrupt Parquet instead of reporting an empty source", async () =>
  {
    expect(() =>
      parseOverturePlace({
        id: "unsupported",
        geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] },
      })
    )
      .toThrow("OVERTURE_GEOMETRY_UNSUPPORTED");
    const asset = publication.assets[0];
    if (asset === undefined) throw new Error("Missing fixture asset");
    const corrupt = new OvertureSource(async (input, options) =>
    {
      const response = await fixture.fetchRequest(input, options);
      if (response.status !== 206) return response;
      return new Response(new Uint8Array((await response.arrayBuffer()).byteLength), {
        status: 206,
        headers: response.headers,
      });
    });
    await expect(corrupt.batch([asset], { asset: 0, row: 0 }, 1, null, null)).rejects.toThrow(
      "OVERTURE_PARQUET_UNSUPPORTED_OR_INVALID",
    );
  });
});

function optionalListRecord(field: string, value: unknown): Record<string, unknown>
{
  return {
    id: "optional-list-control",
    geometry: { type: "Point", coordinates: [-54.5, -25.5] },
    names: { primary: "Published source name" },
    taxonomy: {
      primary: "electrician",
      ...(field === "hierarchy" || field === "alternates" ? { [field]: value } : {}),
    },
    ...(field === "hierarchy" || field === "alternates" ? {} : { [field]: value }),
    sources: [{ property: "", dataset: "Fixture raw provenance" }],
  };
}

const optionalListFields = ["phones", "emails", "websites", "socials", "hierarchy", "alternates"];

function optionalListValues(field: string, record: Record<string, unknown>): readonly string[]
{
  const place = parseOverturePlace(record);
  return field === "phones" ? place.phones : field === "emails"
    ? place.emails
    : field === "websites" || field === "socials"
    ? place.links
    : place.categoryCodes.slice(1);
}

describe("Blank optional Overture list members", () =>
{
  it.each(optionalListFields)(
    "omits blank/whitespace %s members, preserves valid raw values and raw-record provenance",
    (field) =>
    {
      const record = optionalListRecord(field, [
        "",
        " ",
        "\t",
        "  published value  ",
        "\r\n",
        "second value",
      ]);
      const raw = JSON.stringify(record);
      expect(optionalListValues(field, record)).toEqual(["  published value  ", "second value"]);
      expect(parseOverturePlace(record).contentHash).toBe(createHash("sha256").update(raw).digest("hex"));
      expect(JSON.stringify(record)).toBe(raw);
      const control = optionalListRecord(field, ["  published value  ", "second value"]);
      expect(optionalListValues(field, control)).toEqual(optionalListValues(field, record));
    },
  );
  it.each(optionalListFields)("treats an all-blank %s list as absent", (field) =>
  {
    expect(optionalListValues(field, optionalListRecord(field, ["", " ", "\t", "\r\n", "\u00a0"]))).toEqual(
      [],
    );
  });
  it.each([null, 42, false, { value: "" }, []])(
    "rejects non-string optional members %j rather than skipping malformed data",
    (value) =>
    {
      for (const field of optionalListFields)
      {
        expect(() => parseOverturePlace(optionalListRecord(field, ["", value]))).toThrow(
          "OVERTURE_TEXT_INVALID",
        );
      }
    },
  );
  it("keeps required IDs and optional list containers strict", () =>
  {
    expect(() => parseOverturePlace({ ...optionalListRecord("phones", [""]), id: " " })).toThrow(
      "OVERTURE_TEXT_INVALID",
    );
    expect(() => parseOverturePlace(optionalListRecord("phones", ""))).toThrow("OVERTURE_LIST_INVALID");
  });
  it("advances bounded native capture past blank-list rows while excluding a bbox candidate in a polygon hole", async () =>
  {
    const records: readonly Record<string, unknown>[] = [
      {
        ...optionalListRecord("phones", ["", "+554532220000", "\t"]),
        id: "blank-first",
        addresses: [{ freeform: " \t\r\n", country: "BR", locality: " \t" }],
        websites: [""],
        emails: [" "],
        socials: [""],
      },
      {
        ...optionalListRecord("websites", ["", "https://fixture.example/"]),
        id: "outside-polygon",
        addresses: [{ freeform: " \t\r\n", country: "BR", locality: " \t" }],
        geometry: { type: "Point", coordinates: [-54.575, -25.575] },
        phones: [""],
      },
      {
        ...optionalListRecord("emails", ["\n", "valid@fixture.example"]),
        id: "valid-after-blank",
        addresses: [{ freeform: " \t\r\n", country: "BR", locality: " \t" }],
        phones: [""],
        websites: [""],
      },
    ];
    const columns: readonly ColumnSource[] = [
      { name: "id", type: "STRING", data: records.map((record) => record["id"]) },
      { name: "geometry", type: "GEOMETRY", data: records.map((record) => record["geometry"]) },
      ...["names", "taxonomy", "phones", "websites", "emails", "socials", "sources", "addresses"].map((
        name,
      ): ColumnSource => ({ name, type: "JSON", data: records.map((record) => record[name]) })),
      {
        name: "bbox",
        type: "JSON",
        data: records.map((_, index) => ({
          xmin: index === 1 ? -54.575 : -54.5,
          xmax: index === 1 ? -54.575 : -54.5,
          ymin: index === 1 ? -25.575 : -25.5,
          ymax: index === 1 ? -25.575 : -25.5,
        })),
      },
    ];
    const native = nativeSchemaFixture(columns);
    const originalBoundary = fixtureBoundary("4108304");
    const outer = originalBoundary.polygons[0]?.[0];
    if (outer === undefined) throw new Error("Missing fixture polygon");
    const boundary: OvertureBoundary = {
      ...originalBoundary,
      polygons: [[outer, [
        [-54.6, -25.6],
        [-54.55, -25.6],
        [-54.55, -25.55],
        [-54.6, -25.55],
        [-54.6, -25.6],
      ]]],
    };
    let cursor = { asset: 0, row: 0 };
    let scanned = 0;
    const captured: string[] = [];
    for (let index = 0; index < 3; index++)
    {
      const batch = await native.source.batch([native.asset], cursor, 1, boundary, null);
      scanned += batch.scanned;
      for (const place of batch.places)
      {
        captured.push(place.id);
      }
      if (index < 2)
      {
        expect(batch.cursor).toEqual({ asset: 0, row: index + 1 });
        if (batch.cursor === null) throw new Error("Capture ended before the final valid record");
        cursor = batch.cursor;
      }
      else expect(batch.cursor).toBeNull();
    }
    expect(scanned).toBe(3);
    expect(captured).toEqual(["blank-first", "outside-polygon", "valid-after-blank"]);
  });
});

type OptionalScalarField =
  | "primaryName"
  | "primaryCategory"
  | "operatingStatus"
  | "freeform"
  | "locality"
  | "postcode"
  | "region"
  | "country";

const optionalScalarFields: readonly OptionalScalarField[] = [
  "primaryName",
  "primaryCategory",
  "operatingStatus",
  "freeform",
  "locality",
  "postcode",
  "region",
  "country",
];

function optionalScalarRecord(field: OptionalScalarField, value: unknown): Record<string, unknown>
{
  return {
    ...optionalListRecord("phones", []),
    names: { primary: field === "primaryName" ? value : "Published source name" },
    taxonomy: { primary: field === "primaryCategory" ? value : "electrician" },
    operating_status: field === "operatingStatus" ? value : null,
    addresses: [{
      freeform: null,
      locality: null,
      postcode: null,
      region: null,
      country: null,
      ...(field === "primaryName" || field === "primaryCategory" || field === "operatingStatus"
        ? {}
        : { [field]: value }),
    }],
  };
}

function optionalScalarValue(field: OptionalScalarField, record: Record<string, unknown>): string | null
{
  const place = parseOverturePlace(record);
  if (field === "primaryName") return place.names[0] ?? null;
  if (field === "primaryCategory") return place.categoryCodes[0] ?? null;
  if (field === "operatingStatus") return place.operatingStatus;
  return place.addresses[0]?.[field] ?? null;
}

describe("Blank optional Overture scalar values", () =>
{
  it.each(optionalScalarFields)(
    "treats empty and whitespace-only %s as absent while retaining raw provenance",
    (field) =>
    {
      const control = parseOverturePlace(optionalScalarRecord(field, null));
      for (const value of [undefined, null, "", " ", "\t\r\n", "\u00a0"])
      {
        const record = optionalScalarRecord(field, value);
        const raw = JSON.stringify(record);
        const parsed = parseOverturePlace(record);
        expect(optionalScalarValue(field, record)).toBeNull();
        expect({ ...parsed, contentHash: control.contentHash }).toEqual(control);
        expect(parsed.contentHash).toBe(createHash("sha256").update(raw).digest("hex"));
        expect(JSON.stringify(record)).toBe(raw);
      }
    },
  );
  it.each(optionalScalarFields)("preserves a nonblank %s exactly as published", (field) =>
  {
    const value = "  published value  ";
    const record = optionalScalarRecord(field, value);
    expect(optionalScalarValue(field, record)).toBe(value);
    expect(parseOverturePlace(record).contentHash).toBe(
      createHash("sha256").update(JSON.stringify(record)).digest("hex"),
    );
  });
  it.each(optionalScalarFields)("rejects non-string %s values instead of treating them as absent", (field) =>
  {
    for (const value of [42, false, [], {}])
    {
      expect(() => parseOverturePlace(optionalScalarRecord(field, value))).toThrow("OVERTURE_TEXT_INVALID");
    }
  });
  it("keeps required IDs, common-name members and geometry strict", () =>
  {
    const record = optionalScalarRecord("freeform", " ");
    for (const id of ["", " ", "\t\r\n", null, 42])
    {
      expect(() => parseOverturePlace({ ...record, id })).toThrow("OVERTURE_TEXT_INVALID");
    }
    expect(() => parseOverturePlace({ ...record, names: { common: { en: " " } } })).toThrow(
      "OVERTURE_TEXT_INVALID",
    );
    expect(() => parseOverturePlace({ ...record, geometry: { type: "LineString", coordinates: [] } }))
      .toThrow("OVERTURE_GEOMETRY_UNSUPPORTED");
    expect(() => parseOverturePlace({ ...record, geometry: { type: "Point", coordinates: [-181, 0] } }))
      .toThrow("OVERTURE_POINT_INVALID");
  });
});

describe("grouped source resolution", () =>
{
  it("resolves a frozen two-city footprint once without importing outside its union", async () =>
  {
    fixture.publish("2026-10-01.0", [
      fixturePlace("foz"),
      { ...fixturePlace("santa"), longitude: -54.2, city: "Santa Terezinha de Itaipu" },
      { ...fixturePlace("outside"), longitude: -53.0 },
    ]);
    const publication = await source.publication(
      "https://stac.overture.fixture/catalog.json",
      "2026-10-01.0",
    );
    const boundaries = [fixtureBoundary("4108304"), fixtureBoundary("4124053")];
    const first = await source.batch(publication.assets, { asset: 0, row: 0 }, 1000, boundaries, null);
    const second = await source.batch(
      publication.assets,
      first.cursor ?? { asset: 0, row: 2 },
      1000,
      boundaries,
      null,
    );
    expect([...first.places, ...second.places].map((place) => place.id)).toEqual(["foz", "santa"]);
    expect(second.cursor).toBeNull();
  });
  it("checkpoints by full row group, resolves moved facts and completes missing IDs against the pinned release", async () =>
  {
    const pinned = await source.publication("https://stac.overture.fixture/catalog.json", "2026-10-01.0");
    const first = await source.lookupGroup(pinned.assets, { asset: 0, group: 0 }, ["outside", "absent"]);
    expect(first.places).toEqual([]);
    expect(first.scanned).toBe(2);
    expect(first.cursor).toEqual({ asset: 0, group: 1 });
    // A new reader resumes from the persisted group cursor, independent of a process-local cache.
    const restarted = new OvertureSource(fixture.fetchRequest);
    const last = await restarted.lookupGroup(pinned.assets, { asset: 0, group: 1 }, ["outside", "absent"]);
    expect(last.places.map((place) => place.id)).toEqual(["outside"]);
    expect(last.places[0]?.position).toEqual([-53, -25.5]);
    expect(last.scanned).toBe(1);
    expect(last.cursor).toBeNull();
    const historical = await restarted.lookupGroup(publication.assets, { asset: 0, group: 0 }, [
      "first",
      "outside",
    ]);
    expect(historical.places.map((place) => place.id)).toEqual(["first"]);
  });
  it("reads only the ID column of unmatched groups", async () =>
  {
    const native = nativeSchemaFixture(requiredSchemaColumns);
    const ranges: string[] = [];
    const assetBytes = Buffer.from(
      parquetWriteBuffer({ columnData: [...requiredSchemaColumns], rowGroupSize: 3 }),
    );
    const metadata = await parquetMetadataAsync({
      byteLength: assetBytes.length,
      slice: (start, end) =>
        Promise.resolve(
          assetBytes.subarray(start, end).buffer.slice(
            assetBytes.subarray(start, end).byteOffset,
            assetBytes.subarray(start, end).byteOffset + assetBytes.subarray(start, end).length,
          ),
        ),
    });
    const observed = new OvertureSource((_input, options) =>
    {
      const range = new Headers(options?.headers).get("range") ?? "";
      ranges.push(range);
      const match = range.match(/^bytes=(\d+)-(\d+)$/u);
      if (match === null) throw new Error("Missing range");
      const start = Number(match[1]);
      const end = Number(match[2]) + 1;
      return Promise.resolve(
        new Response(assetBytes.subarray(start, end), {
          status: 206,
          headers: {
            etag: native.asset.etag,
            "content-range": `bytes ${String(start)}-${String(end - 1)}/${String(assetBytes.length)}`,
          },
        }),
      );
    });
    expect((await observed.lookupGroup([native.asset], { asset: 0, group: 0 }, ["missing"])).places).toEqual(
      [],
    );
    const geometry = metadata.row_groups[0]?.columns.find((column) =>
      column.meta_data?.path_in_schema[0] === "geometry"
    );
    const start = Number(geometry?.meta_data?.data_page_offset);
    const end = start + Number(geometry?.meta_data?.total_compressed_size);
    // Metadata footer reads may overlap small fixture columns; the data-range read itself must be ID-only.
    expect(ranges).not.toContain(`bytes=${String(start)}-${String(end - 1)}`);
    const identifier = metadata.row_groups[0]?.columns.find((column) =>
      column.meta_data?.path_in_schema[0] === "id"
    );
    const identifierStart = Number(
      identifier?.meta_data?.dictionary_page_offset ?? identifier?.meta_data?.data_page_offset,
    );
    const identifierEnd = identifierStart + Number(identifier?.meta_data?.total_compressed_size);
    expect(ranges).toContain(`bytes=${String(identifierStart)}-${String(identifierEnd - 1)}`);
  });
  it("rejects duplicate matched IDs and malformed required IDs", async () =>
  {
    const duplicate = nativeSchemaFixture(
      requiredSchemaColumns.map((column) => ({
        ...column,
        data: column.name === "id" ? ["duplicate", "duplicate"] : [column.data[0], column.data[0]],
      })),
    );
    await expect(duplicate.source.lookupGroup([duplicate.asset], { asset: 0, group: 0 }, ["duplicate"]))
      .rejects.toThrow("OVERTURE_ID_LOOKUP_INCONSISTENT");
    const invalid = nativeSchemaFixture(
      requiredSchemaColumns.map((column) => column.name === "id" ? { ...column, data: [" "] } : column),
    );
    await expect(invalid.source.lookupGroup([invalid.asset], { asset: 0, group: 0 }, ["missing"]))
      .rejects.toThrow("OVERTURE_TEXT_INVALID");
  });
  it("rejects incomplete and changed-identity ranges before claiming completion", async () =>
  {
    const asset = publication.assets[0];
    if (asset === undefined) throw new Error("Missing fixture asset");
    const truncated = new OvertureSource(async (input, options) =>
    {
      const response = await fixture.fetchRequest(input, options);
      const bytes = await response.arrayBuffer();
      return new Response(bytes.slice(0, Math.max(0, bytes.byteLength - 1)), {
        status: 206,
        headers: response.headers,
      });
    });
    await expect(truncated.lookupGroup([asset], { asset: 0, group: 0 }, ["missing"]))
      .rejects.toThrow("OVERTURE_RANGE_TRUNCATED");
    const changed = new OvertureSource(async (input, options) =>
    {
      const response = await fixture.fetchRequest(input, options);
      const headers = new Headers(response.headers);
      headers.set("etag", "changed");
      return new Response(await response.arrayBuffer(), { status: 206, headers });
    });
    await expect(changed.lookupGroup([asset], { asset: 0, group: 0 }, ["missing"]))
      .rejects.toThrow("OVERTURE_RANGE_IDENTITY_CHANGED");
  });
});
