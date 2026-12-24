import { sql } from "kysely";

type RegionNameColumn = "city.name" | "subdivision.name" | "country.name" | "name";

export function normalizedRegionColumn(column: RegionNameColumn)
{
  return sql<string>`lower(btrim(regexp_replace(normalize(${
    sql.ref(column)
  }, NFD), U&'[\\0300-\\036F]', '', 'g')))`;
}
