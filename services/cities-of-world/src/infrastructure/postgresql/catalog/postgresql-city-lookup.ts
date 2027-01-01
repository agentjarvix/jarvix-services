import { type Kysely, sql } from "kysely";
import {
  type RegionCityCandidate,
  RegionCityCandidateSchema,
  type RegionCityQuery,
} from "../../../domain/repositories/catalog/i-region-repository.ts";
import type { DB } from "../generated/database.ts";
import { brazilianSubdivisionNames, normalizeRegionName } from "./brazilian-region-names.ts";
import { countryCodesNamed } from "./country-names.ts";
import { normalizedRegionColumn } from "./postgresql-region-name.ts";

/** The names one stored field holds, such as "Paraguay / Paraguái": each one is a name of its own. */
const nameSeparator = /\s*\/\s*/u;

function statedNames(value: string): readonly string[]
{
  return normalizeRegionName(value).split(nameSeparator).filter((name) => name !== "");
}

function textArray(values: readonly string[])
{
  return sql`ARRAY[${sql.join(values)}]::text[]`;
}

/** The normalized names of a stored field, one per name it holds. */
function storedNames(column: "subdivision.name" | "country.name")
{
  return sql<string[]>`regexp_split_to_array(${normalizedRegionColumn(column)}, '[[:space:]]*/[[:space:]]*')`;
}

/**
 * Whether the joined country is the one a person named: by its code, by any name it is stored under, or by its
 * name in Portuguese, English or Spanish.
 */
function countryNamed(value: string)
{
  const codes = countryCodesNamed(value);
  const byName = sql<boolean>`${storedNames("country.name")} && ${textArray(statedNames(value))}`;
  return codes.length === 0
    ? byName
    : sql<boolean>`(${byName} OR country.country_code = ANY(${textArray(codes)}))`;
}

/** Whether any country of the catalog is the one a person named, so an unknown country is told apart from an empty search. */
export async function countryIsKnown(database: Kysely<DB>, value: string): Promise<boolean>
{
  const country = await database.selectFrom("region as country")
    .select("country.id")
    .where("country.kind", "=", "COUNTRY")
    .where(countryNamed(value))
    .limit(1)
    .executeTakeFirst();
  return country !== undefined;
}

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
    const subdivisionNames = storedNames("subdivision.name");
    const stated = textArray(statedNames(query.subdivision));
    cityQuery = brazilianAliases === undefined
      ? cityQuery.where(sql<boolean>`${subdivisionNames} && ${stated}`)
      : cityQuery.where((expression) =>
        expression.or([
          sql<boolean>`${subdivisionNames} && ${stated}`,
          expression.and([
            expression("subdivision.kind", "=", "STATE"),
            expression("country.kind", "=", "COUNTRY"),
            countryNamed("Brasil"),
            sql<boolean>`${subdivisionNames} && ${textArray(brazilianAliases)}`,
          ]),
        ])
      );
  }
  if (query.country !== undefined)
  {
    cityQuery = cityQuery.where("country.kind", "=", "COUNTRY").where(countryNamed(query.country));
  }
  return cityQuery;
}

/** Whether a live city's normalized name or one of its Overture aliases is exactly the stated name. */
function namedExactly(name: string)
{
  return sql<boolean>`(${normalizedRegionColumn("city.name")} = ${name}
    OR normalized_region_aliases(city.overture) @> ARRAY[${name}]::text[])`;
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
        sql<boolean>`normalized_region_aliases(city.overture) @> ARRAY[${name}]::text[]`,
      ])
    )
    .orderBy(sql`${namedExactly(name)} DESC`)
    .orderBy("city.name")
    .limit(citySearchLimit)
    .execute())
    .map((city) => RegionCityCandidateSchema.parse(city));
}
