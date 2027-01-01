import { CamelCasePlugin, type CompiledQuery, Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { PostgreSqlCityBatches } from "../src/infrastructure/postgresql/catalog/postgresql-city-batches.ts";
import { PostgreSqlRegions } from "../src/infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";

interface InsertedRegion
{
  readonly id: string;
}

interface PlanRow
{
  readonly "QUERY PLAN": string;
}

let environment: DatabaseEnvironment | undefined;
let owner: Kysely<DB> | undefined;
let runtime: Kysely<DB> | undefined;
let regions: PostgreSqlRegions;

function database(): Kysely<DB>
{
  if (owner === undefined) throw new Error("PostgreSQL fixture is unavailable");
  return owner;
}

function runtimeDatabase(): Kysely<DB>
{
  if (runtime === undefined) throw new Error("PostgreSQL fixture is unavailable");
  return runtime;
}

async function region(kind: "COUNTRY" | "STATE" | "CITY", name: string, parentId?: string): Promise<string>
{
  return (await database().insertInto("region").values({
    kind,
    name,
    ...(parentId === undefined ? {} : { parentId }),
  })
    .returning("id").executeTakeFirstOrThrow()).id;
}

/** A city whose Overture record carries an alias, as the catalog load writes it. */
async function aliasedCity(name: string, alias: string, parentId: string): Promise<string>
{
  const { rows: [row] } = await sql<
    InsertedRegion
  >`INSERT INTO region (kind, name, parent_id, overture)
    VALUES ('CITY', ${name}, ${parentId}::uuid, jsonb_build_object('divisionId', ${name}::text,
      'release', '2026-11-18.0', 'sourceName', ${name}::text, 'aliases', jsonb_build_array(${alias}::text)))
    RETURNING id`.execute(database());
  if (row === undefined) throw new Error("Expected a Region fixture");
  return row.id;
}

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  runtime = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  regions = new PostgreSqlRegions(runtime);
  const brazil = await region("COUNTRY", "Brasil");
  const parana = await region("STATE", "Paraná", brazil);
  const bahia = await region("STATE", "Bahia", brazil);
  await region("CITY", "Foz do Jordão", parana);
  await region("CITY", "Foz do Iguaçu", parana);
  await region("CITY", "Foz", bahia);
  await aliasedCity("Cidade das Cataratas", "Iguacu", parana);
  for (const index of Array.from({ length: 12 }, (_, position) => position))
  {
    await region("CITY", `Santa Cidade ${String(index).padStart(2, "0")}`, bahia);
  }
}, 300000);

afterAll(async () =>
{
  await runtime?.destroy();
  await owner?.destroy();
  await environment?.stop();
}, 300000);

it("offers the exact city first, then the cities whose name starts with what the person typed", async () =>
{
  expect(await regions.searchCities({ city: "foz" })).toEqual([
    expect.objectContaining({ name: "Foz", subdivision: "Bahia" }),
    expect.objectContaining({ name: "Foz do Iguaçu", subdivision: "Paraná" }),
    expect.objectContaining({ name: "Foz do Jordão", subdivision: "Paraná" }),
  ]);
  expect((await regions.searchCities({ city: "Foz", subdivision: "PR" })).map((city) => city.name)).toEqual([
    "Foz do Iguaçu",
    "Foz do Jordão",
  ]);
  expect(await regions.searchCities({ city: "Iguaçu" })).toEqual([
    expect.objectContaining({ name: "Cidade das Cataratas", subdivision: "Paraná" }),
  ]);
});

it("matches the typed name literally and returns eleven cities at most, so a full page asks to narrow", async () =>
{
  await expect(regions.searchCities({ city: "F_z" })).resolves.toEqual([]);
  await expect(regions.searchCities({ city: "%" })).resolves.toEqual([]);
  expect(await regions.searchCities({ city: "Santa" })).toHaveLength(11);
});

it("searches typed city names through the prefix index", async () =>
{
  if (environment === undefined) throw new Error("PostgreSQL fixture is unavailable");
  let searchQuery: CompiledQuery | undefined;
  const logged = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities") }),
    }),
    plugins: [new CamelCasePlugin()],
    log(event)
    {
      if (event.level === "query" && event.query.sql.includes(" LIKE ")) searchQuery = event.query;
    },
  });
  const client = new pg.Client({ connectionString: environment.connectionUrl("cities") });
  await client.connect();
  try
  {
    // A catalog of a realistic size, so the planner's choice is the one it makes in production.
    await sql`INSERT INTO region (kind, name, parent_id)
      SELECT 'CITY', 'Cidade ' || position, state.id FROM region state,
        generate_series(1, 20000) AS position WHERE state.kind = 'STATE' AND state.name = 'Bahia'`
      .execute(database());
    await sql`ANALYZE region`.execute(database());
    await new PostgreSqlRegions(logged).searchCities({ city: "Foz" });
    if (searchQuery === undefined) throw new Error("The city search query was not captured");
    const plan = await client.query<PlanRow>(`EXPLAIN ${searchQuery.sql}`, [...searchQuery.parameters]);
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "region_city_normalized_name_parent_index",
    );
    // The typed name's prefix is an index range, not a filter over every live city.
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("~>=~");
  }
  finally
  {
    await client.end();
    await logged.destroy();
  }
});

it("reads many regions in one call and leaves unknown ids out", async () =>
{
  const brazil = await region("COUNTRY", "Brasil");
  const state = await region("STATE", "Paraná", brazil);
  const unknown = "01900000-0000-7000-8000-000000000000";
  const found = await regions.readMany([state, brazil, unknown]);
  expect(found.map((entry) => entry.id).sort()).toEqual([brazil, state].sort());
  expect(await regions.readMany([])).toEqual([]);
});

it("leaves a city that left the release out of the search, and still reads it where it is referenced", async () =>
{
  const brazil = await region("COUNTRY", "Brasil");
  const state = await region("STATE", "Goiás", brazil);
  const retired = await region("CITY", "Cidade Retirada", state);
  expect((await regions.searchCities({ city: "Cidade Retirada" })).map((city) => city.regionId)).toEqual([
    retired,
  ]);
  await sql`UPDATE region SET deleted_at = now() WHERE id = ${retired}::uuid`.execute(database());
  expect(await regions.searchCities({ city: "Cidade Retirada" })).toEqual([]);
  expect(await regions.searchCities({ city: "Cidade" })).not.toContainEqual(
    expect.objectContaining({ regionId: retired }),
  );
  const [referenced] = await new PostgreSqlCityBatches(runtimeDatabase()).readRegions([retired]);
  expect(referenced).toMatchObject({ id: retired, name: "Cidade Retirada", deleted: true });
});

async function countryWithCity(
  country: string,
  code: string | null,
  state: string,
  city: string,
): Promise<string>
{
  const countryId = await region("COUNTRY", country);
  if (code !== null)
  {
    await sql`UPDATE region SET country_code = ${code} WHERE id = ${countryId}::uuid`.execute(database());
  }
  return await region("CITY", city, await region("STATE", state, countryId));
}

it("finds a city when the country is given by any of its names or by its code", async () =>
{
  const asuncion = await countryWithCity("Paraguay / Paraguái", "PY", "Central", "Lambaré Sintética");
  const german = await countryWithCity("Deutschland", "DE", "Bayern", "Stadtbeispiel");
  const american = await countryWithCity("United States", "US", "Ohio", "Townexample");
  const ids = async (country: string, city: string, subdivision?: string): Promise<readonly string[]> =>
    (await regions.searchCities({ city, country, ...(subdivision === undefined ? {} : { subdivision }) }))
      .map((found) => found.regionId);
  for (const country of ["Paraguay", "Paraguai", "Paraguái", "PY", "py", "Paraguay / Paraguái", "PARAGUAY"])
  {
    expect(await ids(country, "Lambaré Sintética")).toEqual([asuncion]);
  }
  for (const country of ["Alemanha", "Germany", "Alemania", "DE", "Deutschland"])
  {
    expect(await ids(country, "Stadtbeispiel")).toEqual([german]);
  }
  for (const country of ["Estados Unidos", "United States", "US"])
  {
    expect(await ids(country, "Townexample")).toEqual([american]);
  }
  expect(await ids("Paraguay", "Lambaré Sintética", "Central")).toEqual([asuncion]);
});

it("finds a Brazilian city by Brasil, Brazil or BR, and a state by any of its stored names", async () =>
{
  const brazil = await region("COUNTRY", "Brasil");
  await sql`UPDATE region SET country_code = 'BR' WHERE id = ${brazil}::uuid`.execute(database());
  const state = await region("STATE", "Ilha Fictícia / Fictional Island", brazil);
  const city = await region("CITY", "Vila Catalogada", state);
  for (const country of ["Brasil", "Brazil", "BR", "Brasil / Brazil"])
  {
    expect((await regions.searchCities({ city: "Vila Catalogada", country })).map((found) => found.regionId))
      .toEqual([city]);
  }
  for (const subdivision of ["Ilha Fictícia", "Fictional Island", "ilha ficticia / fictional island"])
  {
    expect(
      (await regions.searchCities({ city: "Vila Catalogada", subdivision })).map((found) => found.regionId),
    )
      .toEqual([city]);
  }
});

it("never returns a city of another country, and tells an unknown country from a known one", async () =>
{
  const first = await countryWithCity("Paraguay / Paraguái", "PY", "Central", "Homônima Sintética");
  const second = await countryWithCity("Uruguay", "UY", "Canelones", "Homônima Sintética");
  expect((await regions.searchCities({ city: "Homônima Sintética" })).map((found) => found.regionId).sort())
    .toEqual([first, second].sort());
  expect(
    (await regions.searchCities({ city: "Homônima Sintética", country: "Paraguai" })).map((found) =>
      found.regionId
    ),
  )
    .toEqual([first]);
  expect(
    (await regions.searchCities({ city: "Homônima Sintética", country: "UY" })).map((found) =>
      found.regionId
    ),
  )
    .toEqual([second]);
  expect(await regions.searchCities({ city: "Homônima Sintética", country: "Alemanha" })).toEqual([]);
  expect(await regions.isCountryKnown("Paraguai")).toBe(true);
  expect(await regions.isCountryKnown("UY")).toBe(true);
  expect(await regions.isCountryKnown("Atlantis")).toBe(false);
  expect(await regions.isCountryKnown("ZZ")).toBe(false);
});
