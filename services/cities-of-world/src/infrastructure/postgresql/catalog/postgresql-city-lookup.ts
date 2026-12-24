import { type Kysely, sql } from "kysely";
import {
  type RegionCityCandidate,
  RegionCityCandidateSchema,
  type RegionCityMatch,
  type RegionCityQuery,
} from "../../../domain/repositories/catalog/i-region-repository.ts";
import type { DB } from "../generated/database.ts";
import {
  BrazilianCountryNames,
  brazilianSubdivisionNames,
  normalizeRegionName,
} from "./brazilian-region-names.ts";
import { normalizedRegionColumn } from "./postgresql-region-name.ts";

const normalizedBrazilianCountries = BrazilianCountryNames.map(normalizeRegionName);

/** Live cities, with their subdivision and country joined and filtered by the stated subdivision and country names. */
function liveCities(database: Kysely<DB>, query: Omit<RegionCityQuery, "city">)
{
  let cityQuery = database.selectFrom("region as city")
    .leftJoin("region as subdivision", "subdivision.id", "city.parentId")
    .leftJoin(
      "region as country",
      (join) =>
        join.on(
          sql<
            boolean
          >`country.id = CASE WHEN subdivision.kind = 'COUNTRY' THEN subdivision.id ELSE subdivision.parent_id END`,
        ),
    )
    .where("city.kind", "=", "CITY")
    .where("city.deletedAt", "is", null);
  if (query.subdivision !== undefined)
  {
    const subdivision = normalizeRegionName(query.subdivision);
    const brazilianAliases = brazilianSubdivisionNames(subdivision);
    const subdivisionName = normalizedRegionColumn("subdivision.name");
    cityQuery = brazilianAliases === undefined
      ? cityQuery.where(subdivisionName, "=", subdivision)
      : cityQuery.where((expression) =>
        expression.or([
          expression(subdivisionName, "=", subdivision),
          expression.and([
            expression("subdivision.kind", "=", "STATE"),
            expression("country.kind", "=", "COUNTRY"),
            expression(normalizedRegionColumn("country.name"), "in", normalizedBrazilianCountries),
            expression(subdivisionName, "in", brazilianAliases),
          ]),
        ])
      );
  }
  if (query.country !== undefined)
  {
    const country = normalizeRegionName(query.country);
    cityQuery = normalizedBrazilianCountries.includes(country)
      ? cityQuery.where("country.kind", "=", "COUNTRY")
        .where(normalizedRegionColumn("country.name"), "in", normalizedBrazilianCountries)
      : cityQuery.where(normalizedRegionColumn("country.name"), "=", country);
  }
  return cityQuery;
}

/** Whether a live city's normalized name or one of its Overture aliases is exactly the stated name. */
function namedExactly(name: string)
{
  return sql<boolean>`(${normalizedRegionColumn("city.name")} = ${name}
    OR public.normalized_region_aliases(city.overture) @> ARRAY[${name}]::text[])`;
}

/** Find the one live city a stated name, subdivision and country name, by normalized name or Overture alias. */
export async function findCityRegion(database: Kysely<DB>, query: RegionCityQuery): Promise<RegionCityMatch>
{
  const cities = await liveCities(database, query)
    .select(["city.id", "city.name"])
    .where(namedExactly(normalizeRegionName(query.city)))
    .limit(2)
    .execute();
  const city = cities[0];
  if (cities.length > 1) return { kind: "AMBIGUOUS" };
  return city === undefined ? { kind: "UNKNOWN" } : { kind: "FOUND", regionId: city.id, name: city.name };
}

/** One more than the most options a question offers: a full page means the person narrows the city first. */
export const citySearchLimit = 11;

/**
 * The live cities a typed name may mean: an exact name or alias first, then names that start with it, by name. The
 * person's text is matched literally, never as a pattern.
 */
export async function searchCityRegions(
  database: Kysely<DB>,
  query: RegionCityQuery,
): Promise<readonly RegionCityCandidate[]>
{
  const name = normalizeRegionName(query.city);
  const prefix = name.replaceAll(/[\\%_]/gu, (character) => `\\${character}`) + "%";
  return (await liveCities(database, query)
    .select(["city.id as regionId", "city.name", "subdivision.name as subdivision"])
    .where((expression) =>
      expression.or([
        sql<boolean>`${normalizedRegionColumn("city.name")} LIKE ${prefix} ESCAPE '\\'`,
        sql<boolean>`public.normalized_region_aliases(city.overture) @> ARRAY[${name}]::text[]`,
      ])
    )
    .orderBy(sql`${namedExactly(name)} DESC`)
    .orderBy("city.name")
    .limit(citySearchLimit)
    .execute())
    .map((city) => RegionCityCandidateSchema.parse(city));
}
