import { withPostgreSqlOwnership } from "@agentjarvix/sdk/ownership";
import { parquetWriteBuffer } from "hyparquet-writer";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { expect, it } from "vitest";
import { startDatabaseEnvironment } from "../persistence/postgresql/support/database-environment.ts";
import { loadLatestDivisions } from "../src/application/overture/load-latest-divisions.ts";
import type { OvertureDivisionsOperations } from "../src/application/overture/overture-divisions-contract.ts";
import { loadOvertureDivisions } from "../src/infrastructure/overture/load-overture-divisions.ts";
import { OvertureDivisionsSource } from "../src/infrastructure/overture/overture-divisions-source.ts";
import { captureOvertureIbgeBridge } from "../src/infrastructure/overture/overture-ibge-bridge.ts";
import { PostgreSqlRegions } from "../src/infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";

const release = "2026-11-18.0";
const previousRelease = "2026-10-21.0";

function publicationFixture(
  bytes: Buffer,
  areaBytes: Buffer,
  areaAvailable: () => boolean,
): OvertureDivisionsSource
{
  const etag = "\"divisions-fixture\"";
  return new OvertureDivisionsSource((input, init) =>
  {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "stac.overturemaps.org")
    {
      return Promise.resolve(Response.json({
        latest: release,
        links: [{ rel: "child", href: `https://stac.overturemaps.org/${release}/catalog.json` }],
      }));
    }
    const area = (url.searchParams.get("prefix") ?? url.pathname).includes("type=division_area/");
    if (area && !areaAvailable()) return Promise.resolve(new Response(null, { status: 503 }));
    const prefix = `release/${release}/theme=divisions/type=${area ? "division_area" : "division"}/`;
    const key = `${prefix}part.parquet`;
    const payload = area ? areaBytes : bytes;
    if (url.searchParams.has("list-type"))
    {
      expect(url.searchParams.get("prefix")).toBe(prefix);
      return Promise.resolve(
        new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key></Contents></ListBucketResult>`,
        ),
      );
    }
    expect(url.pathname).toBe(`/${key}`);
    if (init?.method === "HEAD")
    {
      return Promise.resolve(
        new Response(null, { headers: { "content-length": String(payload.length), etag } }),
      );
    }
    const headers = new Headers(init?.headers);
    expect(headers.get("if-match")).toBe(etag);
    const range = headers.get("range")?.match(/^bytes=(\d+)-(\d+)$/u);
    if (range === undefined || range === null) throw new Error("Expected bounded Parquet read");
    const start = Number(range[1]);
    const end = Number(range[2]);
    return Promise.resolve(
      new Response(new Uint8Array(payload.subarray(start, end + 1)), {
        status: 206,
        headers: { etag, "content-range": `bytes ${String(start)}-${String(end)}/${String(payload.length)}` },
      }),
    );
  });
}

it.each([
  { scenario: "one verified code and a code for another state", secondaryCode: "4205407", conflict: false },
  { scenario: "two verified codes for the same state", secondaryCode: "4113700", conflict: true },
])("replays the pinned Overture publication with $scenario", async ({ secondaryCode, conflict }) =>
{
  let areaAvailable = false;
  const source = publicationFixture(
    Buffer.from(parquetWriteBuffer({
      rowGroupSize: 2,
      columnData: [
        {
          name: "id",
          type: "STRING",
          data: ["foz", "pr", "br", "springfield", "localadmin", "us", "no-country", "osm-city"],
        },
        {
          name: "subtype",
          type: "STRING",
          data: [
            "locality",
            "region",
            "country",
            "locality",
            "localadmin",
            "country",
            "locality",
            "locality",
          ],
        },
        { name: "country", type: "STRING", data: ["BR", "BR", "BR", "US", "US", "US", null, "BR"] },
        { name: "region", type: "STRING", data: ["BR-PR", "BR-PR", null, null, null, null, null, "BR-PR"] },
        {
          name: "parent_division_id",
          type: "STRING",
          data: ["pr", "br", null, "localadmin", "us", null, null, "pr"],
        },
        {
          name: "names",
          type: "JSON",
          data: [
            "Foz do Iguacu",
            "Parana",
            "Brazil",
            "Springfield",
            "Administrative parent",
            "United States",
            "Locality without a country",
            "Santa Terezinha de Itaipu",
          ].map(
            (primary) => ({ primary }),
          ),
        },
        {
          name: "sources",
          type: "JSON",
          data: [
            [{ dataset: "Wikidata", record_id: "Q37545" }],
            [],
            [],
            [],
            [],
            [],
            [],
            [{
              dataset: "OpenStreetMap",
              record_id: "r321@1",
            }],
          ],
        },
      ],
    })),
    Buffer.from(parquetWriteBuffer({
      columnData: [
        { name: "division_id", type: "STRING", data: ["foz"] },
        { name: "is_land", type: "BOOLEAN", data: [true] },
        { name: "subtype", type: "STRING", data: ["locality"] },
        { name: "region", type: "STRING", data: ["BR-PR"] },
        {
          name: "geometry",
          type: "GEOMETRY",
          data: [{ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }],
        },
      ],
    })),
    () => areaAvailable,
  );
  const environment = await startDatabaseEnvironment();
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  const ownershipPool = new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") });
  const regions = new PostgreSqlRegions(database);
  let wikidataQueries = 0;
  const operations: OvertureDivisionsOperations = {
    publish: (input, signal) => loadOvertureDivisions(regions, source, input.release, input.bridge, signal),
    captureBridge: (signal) =>
      captureOvertureIbgeBridge(
        signal,
        (input) =>
        {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.hostname === "query-next.wikidata.org")
          {
            wikidataQueries++;
            return Promise.resolve(Response.json({
              results: {
                bindings: ["4108304", secondaryCode].map((value) => ({
                  item: { value: "http://www.wikidata.org/entity/Q37545" },
                  code: { value },
                })),
              },
            }));
          }
          if (url.hostname === "overpass-api.de")
          {
            return Promise.resolve(Response.json({
              elements: [
                { type: "relation", id: 321, tags: { "IBGE:GEOCODIGO": "4124053" } },
                { type: "relation", id: 654, tags: { "IBGE:GEOCODIGO": "41" } },
              ],
            }));
          }
          expect(url.hostname).toBe("servicodados.ibge.gov.br");
          return Promise.resolve(Response.json([
            { id: 4108304, state: "PR" },
            { id: 4124053, state: "PR" },
            { id: 4113700, state: "PR" },
            { id: 4205407, state: "SC" },
          ].map(({ id, state }) => ({
            id,
            microrregiao: { mesorregiao: { UF: { sigla: state } } },
            "regiao-imediata": null,
          }))));
        },
      ),
  };
  /** One run of the daily job: it ends, and says whether it succeeded; two at once do not both load. */
  const tick = async (): Promise<"success" | "failed" | "busy"> =>
  {
    const outcome = await withPostgreSqlOwnership(
      ownershipPool,
      ["cities-of-world", "overture-divisions"],
      (signal) =>
        loadLatestDivisions({
          ...operations,
          releases: (releasesSignal) =>
            source.releases("https://stac.overturemaps.org/catalog.json", releasesSignal),
          publishedRelease: () => regions.readOvertureRelease(),
        }, signal),
    ).then((result) => result, () => null);
    if (outcome === null) return "failed";
    return outcome.status === "busy" ? "busy" : "success";
  };
  try
  {
    const country = await database.insertInto("region").values({ name: "Brasil", kind: "COUNTRY" })
      .returning("id").executeTakeFirstOrThrow();
    const state = await database.insertInto("region").values({
      name: "Paraná",
      kind: "STATE",
      parentId: country.id,
    })
      .returning("id").executeTakeFirstOrThrow();
    const before = await database.insertInto("region").values({
      name: "Legacy Foz",
      kind: "CITY",
      parentId: state.id,
      municipalityCode: "4108304",
    }).returningAll().executeTakeFirstOrThrow();
    await regions.reconcileOvertureCities(
      { release: previousRelease, bridgeDigest: "0".repeat(64) },
      [
        { divisionId: "foz", name: "Legacy Foz", municipalityCodes: ["4108304"] },
        { divisionId: "londrina", name: "Londrina", municipalityCodes: ["4113700"] },
      ].map((city) => ({
        ...city,
        aliases: [],
        country: { divisionId: "br", name: "Brasil", code: "BR" },
        subdivision: { divisionId: "pr", name: "Paraná", code: "BR-PR" },
      })),
    );
    const previousFoz = await regions.read(before.id);
    const otherCity = await database.selectFrom("region").select("id")
      .where("municipalityCode", "=", "4113700").executeTakeFirstOrThrow();
    const previousOtherCity = await regions.read(otherCity.id);
    expect(await tick()).toBe("failed");
    expect(wikidataQueries).toBe(1);
    expect(await regions.readOvertureRelease()).toBe(previousRelease);
    expect(await regions.read(before.id)).toMatchObject({
      name: "Legacy Foz",
      overture: { release: previousRelease },
    });

    areaAvailable = true;
    // Nothing of the failed load is kept: the next one starts from the latest release and captures the bridge again.
    expect(await tick()).toBe("success");
    expect(wikidataQueries).toBe(2);
    // A load that finds another one running answers busy at once and changes nothing.
    let letGo: () => void = () => undefined;
    const held = new Promise<void>((resolve) =>
    {
      letGo = resolve;
    });
    let begin: () => void = () => undefined;
    const started = new Promise<void>((resolve) =>
    {
      begin = resolve;
    });
    const holder = withPostgreSqlOwnership(
      ownershipPool,
      ["cities-of-world", "overture-divisions"],
      async () =>
      {
        begin();
        await held;
      },
    );
    await started;
    const releaseBefore = await regions.readOvertureRelease();
    expect(await tick()).toBe("busy");
    expect(await regions.readOvertureRelease()).toBe(releaseBefore);
    letGo();
    await holder;
    // Two loads at once: the one that finds the other running does nothing, and the one that finds the release
    // published does nothing either.
    const later = await Promise.all([tick(), tick()]);
    expect(later.every((outcome) => outcome === "success" || outcome === "busy")).toBe(true);
    expect(wikidataQueries).toBe(2);
    const selectLoadedCities = () =>
      database.selectFrom("region").selectAll().where("overture", "is not", null)
        .where("deletedAt", "is", null).orderBy("name").execute();
    const first = await selectLoadedCities();
    expect(first).toMatchObject([
      {
        id: before.id,
        parentId: before.parentId,
        municipalityCode: "4108304",
        overture: { divisionId: "foz", release: conflict ? previousRelease : release },
      },
      ...(conflict ? [{ id: otherCity.id, municipalityCode: "4113700" }] : []),
      { municipalityCode: "4124053", overture: { divisionId: "osm-city" } },
      {
        municipalityCode: null,
        overture: { divisionId: "springfield" },
        overtureBoundaryWkb: null,
      },
    ]);
    if (conflict)
    {
      expect(await regions.read(before.id)).toEqual(previousFoz);
      expect(await regions.read(otherCity.id)).toEqual(previousOtherCity);
    }
    else
    {
      expect(await regions.readOvertureBoundary(before.id)).toMatchObject({ divisionId: "foz", release });
      expect((await regions.read(otherCity.id))?.deletedAt).toBeTruthy();
    }
    expect(await tick()).toBe("success");
    expect(wikidataQueries).toBe(2);
    expect(await selectLoadedCities()).toEqual(first);
    expect(await regions.readOvertureRelease()).toBe(release);
    expect(
      await database.selectFrom("overtureDivisionsPublication").selectAll().where(
        "release",
        "=",
        release,
      ).execute(),
    ).toMatchObject([
      {
        release,
        sourceRefusals: conflict
          ? [{ reference: "foz", detail: "Multiple verified municipality codes (4108304, 4113700)" }]
          : [],
      },
    ]);
  }
  finally
  {
    await Promise.all([ownershipPool.end(), database.destroy()]);
    await environment.stop();
  }
}, 300000);
