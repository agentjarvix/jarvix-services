import { parquetWriteBuffer } from "hyparquet-writer";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { OvertureBoundary } from "../../src/application/overture/overture-source-contract.ts";

export interface OvertureFixturePlace
{
  readonly id: string;
  readonly name: string | null;
  readonly category: string | null;
  readonly longitude: number;
  readonly latitude: number;
  readonly phone?: string;
  readonly street?: string;
  readonly country?: string;
  readonly city?: string;
  readonly confidence?: number;
  readonly status?: string;
}

export interface OvertureFixtureAsset
{
  readonly bytes: Buffer;
  readonly etag: string;
}

export interface OvertureSourceFixture
{
  readonly origin: string;
  readonly requests: string[];
  readonly assets: Map<string, OvertureFixtureAsset>;
  readonly fetchRequest: typeof fetch;
  publish(
    release: string,
    places: readonly OvertureFixturePlace[],
    previousRelease?: string,
    rowGroupSize?: number,
  ): void;
  stop(): Promise<void>;
}

export const overtureFixtureCatalogUrl = "https://stac.overture.fixture/catalog.json";

export const overtureFixtureRoots = ["home_service", "electronics_repair_shop", "architect", "welder"];

/** The taxonomy version the explorer page links. */
export const overtureFixtureTaxonomyVersion = "2026-10-21.0";
const taxonomyVersion = overtureFixtureTaxonomyVersion;

/** A minimal page written for the tests: it links the versioned CSV absolutely, on the labs host, as the real one does. */
const explorerPage =
  `<!doctype html><html><body><ul><li><a href=https://labs.overturemaps.org/web-tools/taxonomy-explorer/taxonomy/${taxonomyVersion}/taxonomy.csv>Taxonomy</a></li></ul></body></html>`;

const taxonomyCsv =
  "taxonomy,primary,displayName,level,isBasic,basicCategory\nhome_service,home_service,Home Service,0,true,home_service\nhome_service > electrician,electrician,Electrician,1,true,electrician\nelectronics_repair_shop,electronics_repair_shop,Electronics repair,0,true,electronics_repair_shop\narchitect,architect,Architect,0,true,architect\nwelder,welder,Welder,0,true,welder\n";

export function fixturePlace(id: string, name = `Fixture ${id}`): OvertureFixturePlace
{
  return {
    id,
    name,
    category: "electrician",
    longitude: -54.50,
    latitude: -25.50,
    country: "BR",
    city: "Foz do Iguaçu",
    phone: `+1202${
      String(createHash("sha256").update(id).digest().readUInt32BE(0) % 10000000).padStart(7, "0")
    }`,
  };
}

export function overtureFixtureParquet(places: readonly OvertureFixturePlace[], rowGroupSize = 2): Buffer
{
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: "id", data: places.map((place) => place.id), type: "STRING" },
      {
        name: "geometry",
        data: places.map((place) => ({ type: "Point", coordinates: [place.longitude, place.latitude] })),
        type: "GEOMETRY",
      },
      {
        name: "names",
        data: places.map((place) =>
          place.name === null ? null : ({ primary: place.name, common: { en: `${place.name} alias` } })
        ),
        type: "JSON",
      },
      {
        name: "taxonomy",
        data: places.map((place) =>
          place.category === null ? null : ({
            primary: place.category,
            hierarchy: [place.category === "electrician" ? "home_service" : place.category, place.category],
          })
        ),
        type: "JSON",
      },
      {
        name: "phones",
        data: places.map((place) => place.phone === undefined ? [] : [place.phone]),
        type: "JSON",
      },
      { name: "emails", data: places.map(() => ["fixture@example.invalid"]), type: "JSON" },
      { name: "websites", data: places.map(() => ["https://example.invalid"]), type: "JSON" },
      { name: "socials", data: places.map(() => []), type: "JSON" },
      {
        name: "sources",
        data: places.map((place) => [{ dataset: "fixture", record_id: place.id }]),
        type: "JSON",
      },
      { name: "confidence", data: places.map((place) => place.confidence ?? null), type: "DOUBLE" },
      { name: "operating_status", data: places.map((place) => place.status ?? null), type: "STRING" },
      {
        name: "addresses",
        data: places.map((
          place,
        ) => [{
          freeform: place.street ?? null,
          locality: place.city ?? null,
          country: place.country ?? null,
        }]),
        type: "JSON",
      },
      {
        name: "bbox",
        data: places.map((place) => ({
          xmin: place.longitude,
          xmax: place.longitude,
          ymin: place.latitude,
          ymax: place.latitude,
        })),
        type: "JSON",
      },
    ],
    rowGroupSize,
  });
  return Buffer.from(buffer);
}

export async function startOvertureSourceFixture(): Promise<OvertureSourceFixture>
{
  const documents = new Map<string, unknown>();
  const assets = new Map<string, OvertureFixtureAsset>();
  const requests: string[] = [];
  const releases: string[] = [];
  const rowsByRelease = new Map<string, readonly OvertureFixturePlace[]>();
  const server = createServer((request, response) =>
  {
    const path = new URL(request.url ?? "", "http://fixture").pathname;
    requests.push(`${request.method ?? "GET"} ${path} ${request.headers.range ?? ""}`);
    if (path.startsWith("/api/v1/localidades/municipios/"))
    {
      const santa = path.endsWith("4124053");
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          id: santa ? 4124053 : 4108304,
          nome: santa ? "Santa Terezinha de Itaipu" : "Foz do Iguaçu",
        }),
      );
      return;
    }
    if (path.startsWith("/api/v3/malhas/municipios/"))
    {
      const santa = path.endsWith("4124053");
      const west = santa ? -54.3 : -54.7;
      const east = santa ? -54.0 : -54.3;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            properties: { codarea: santa ? "4124053" : "4108304" },
            geometry: {
              type: "Polygon",
              coordinates: [[[west, -25.70], [east, -25.70], [east, -25.10], [west, -25.10], [west, -25.70]]],
            },
          }],
        }),
      );
      return;
    }
    if (path === "/guides/places/taxonomy-explorer/")
    {
      // The CSV is linked absolutely, on the labs host.
      response.end(explorerPage);
      return;
    }
    if (path === `/web-tools/taxonomy-explorer/taxonomy/${taxonomyVersion}/taxonomy.csv`)
    {
      response.end(taxonomyCsv);
      return;
    }
    if (path === "/" && request.url?.includes("list-type"))
    {
      response.setHeader("content-type", "application/xml");
      const prefix = new URL(request.url, "http://fixture").searchParams.get("prefix") ?? "";
      const keys = [...assets.keys()].filter((key) => key.startsWith(`/${prefix}`));
      response.end(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${
          keys.map((key) => `<Contents><Key>${key.slice(1)}</Key></Contents>`).join("")
        }</ListBucketResult>`,
      );
      return;
    }
    const asset = assets.get(path);
    if (asset !== undefined)
    {
      response.setHeader("etag", asset.etag);
      response.setHeader("accept-ranges", "bytes");
      if (request.method === "HEAD")
      {
        response.setHeader("content-length", asset.bytes.length);
        response.end();
        return;
      }
      if (request.headers["if-match"] !== undefined && request.headers["if-match"] !== asset.etag)
      {
        response.statusCode = 412;
        response.end();
        return;
      }
      const parts = request.headers.range?.match(/^bytes=(\d+)-(\d+)$/u);
      if (parts === undefined || parts === null)
      {
        response.statusCode = 416;
        response.end();
        return;
      }
      const start = Number(parts[1]);
      const end = Number(parts[2]);
      response.statusCode = 206;
      response.setHeader(
        "content-range",
        `bytes ${String(start)}-${String(end)}/${String(asset.bytes.length)}`,
      );
      response.end(asset.bytes.subarray(start, end + 1));
      return;
    }
    const document = documents.get(path);
    if (document === undefined)
    {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Overture fixture address is invalid");
  const origin = `http://127.0.0.1:${String(address.port)}`;
  return {
    origin,
    requests,
    assets,
    fetchRequest: (input, options) =>
    {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      return fetch(new URL(`${url.pathname}${url.search}`, origin), options);
    },
    publish: (release, places, previousRelease, rowGroupSize = 2) =>
    {
      if (previousRelease !== undefined)
      {
        const previous = rowsByRelease.get(previousRelease) ?? [];
        for (const kind of ["added", "removed", "data_changed", "unchanged"])
        {
          const selected = kind === "removed"
            ? previous.filter((place) => !places.some((current) => current.id === place.id))
            : places.filter((place) =>
            {
              const old = previous.find((candidate) => candidate.id === place.id);
              return kind === "added" ? old === undefined : kind === "data_changed"
                ? old !== undefined && JSON.stringify(old) !== JSON.stringify(place)
                : old !== undefined && JSON.stringify(old) === JSON.stringify(place);
            });
          // Empty partitions are represented by a valid empty Parquet artifact.
          const bytes = Buffer.from(parquetWriteBuffer({
            columnData: [
              { name: "id", type: "STRING", data: selected.map((place) => place.id) },
              {
                name: "bbox",
                type: "JSON",
                data: selected.map((place) => ({
                  xmin: place.longitude,
                  xmax: place.longitude,
                  ymin: place.latitude,
                  ymax: place.latitude,
                })),
              },
            ],
            rowGroupSize,
          }));
          assets.set(`/changelog/${release}/theme=places/type=place/change_type=${kind}/part-0.parquet`, {
            bytes,
            etag: `"${createHash("sha256").update(bytes).digest("hex")}"`,
          });
        }
      }
      rowsByRelease.set(release, places);
      if (!releases.includes(release)) releases.push(release);
      releases.sort();
      const base = `https://stac.overture.fixture/${release}`;
      documents.set("/catalog.json", {
        latest: releases.at(-1),
        links: releases.map((value) => ({
          rel: "child",
          href: `https://stac.overture.fixture/${value}/catalog.json`,
        })),
      });
      documents.set(`/${release}/catalog.json`, {
        "release:version": release,
        links: [
          { rel: "child", href: `${base}/places/catalog.json` },
          ...(previousRelease === undefined
            ? []
            : [{ rel: "prev", href: `https://stac.overture.fixture/${previousRelease}/catalog.json` }]),
        ],
      });
      documents.set(`/${release}/places/catalog.json`, {
        links: [{ rel: "child", href: `${base}/places/place/collection.json` }],
      });
      documents.set(`/${release}/places/place/collection.json`, {
        links: [{ rel: "item", href: `${base}/places/place/item.json` }],
      });
      const bytes = overtureFixtureParquet(places, rowGroupSize);
      const path = `/release/${release}/theme=places/type=place/part-0.parquet`;
      assets.set(path, { bytes, etag: `"${createHash("sha256").update(bytes).digest("hex")}"` });
      documents.set(`/${release}/places/place/item.json`, {
        bbox: [-180, -90, 180, 90],
        assets: {
          aws: {
            href: `https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com${path}`,
            "file:size": bytes.length,
          },
        },
      });
    },
    stop: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error))
      ),
  };
}

/** The two municipalities the fixture serves, as the regions the application hands the source. */
export function fixtureBoundary(municipalityCode: string): OvertureBoundary
{
  const santa = municipalityCode === "4124053";
  const west = santa ? -54.3 : -54.7;
  const east = santa ? -54.0 : -54.3;
  return {
    municipalityCode,
    city: santa ? "Santa Terezinha de Itaipu" : "Foz do Iguaçu",
    polygons: [[[[west, -25.70], [east, -25.70], [east, -25.10], [west, -25.10], [west, -25.70]]]],
    bbox: [west, -25.70, east, -25.10],
    contentHash: createHash("sha256").update(municipalityCode).digest("hex"),
  };
}
