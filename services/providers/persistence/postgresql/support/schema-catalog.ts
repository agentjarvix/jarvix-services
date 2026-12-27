import type pg from "pg";

/** Everything a table is made of, one line each, as PostgreSQL prints it. */
export type TableCatalog = ReadonlyMap<string, readonly string[]>;

interface CatalogRow
{
  readonly name: string;
  readonly part: string;
}

const catalogQuery = `
  WITH tables AS (
    SELECT oid, relname, relkind FROM pg_class
    WHERE relnamespace = 'services_providers'::regnamespace AND starts_with(relname, 'mastra_') AND relkind IN ('r', 'p') AND NOT relispartition
  ), parts AS (
    SELECT oid, CASE relkind WHEN 'p' THEN 'partitioned by ' || pg_get_partkeydef(oid) ELSE 'table' END AS part
      FROM tables
    UNION ALL
    SELECT tables.oid, format('column %s %s%s%s', attname, format_type(atttypid, atttypmod),
        CASE WHEN attnotnull THEN ' not null' END, ' default ' || pg_get_expr(adbin, adrelid))
      FROM tables JOIN pg_attribute ON attrelid = tables.oid AND attnum > 0 AND NOT attisdropped
      LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum
    UNION ALL
    -- Since PostgreSQL 18, NOT NULL is also a constraint; the column already says it.
    SELECT tables.oid, format('constraint %s %s', conname, pg_get_constraintdef(pg_constraint.oid))
      FROM tables JOIN pg_constraint ON conrelid = tables.oid AND contype <> 'n'
    UNION ALL
    SELECT tables.oid, pg_get_indexdef(indexrelid) || CASE WHEN indisreplident THEN ' replica identity' ELSE '' END
      FROM tables JOIN pg_index ON indrelid = tables.oid
    UNION ALL
    SELECT tables.oid, format('trigger %s', pg_get_triggerdef(pg_trigger.oid))
      FROM tables JOIN pg_trigger ON tgrelid = tables.oid AND NOT tgisinternal
  )
  SELECT relname AS name, part FROM parts JOIN tables USING (oid) ORDER BY relname, part`;

/** The Mastra tables of the service's schema, without the partitions. */
export async function readMastraCatalog(client: pg.Client): Promise<TableCatalog>
{
  const catalog = new Map<string, string[]>();
  for (const { name, part } of (await client.query<CatalogRow>(catalogQuery)).rows)
  {
    catalog.set(name, [...catalog.get(name) ?? [], part]);
  }
  return catalog;
}
