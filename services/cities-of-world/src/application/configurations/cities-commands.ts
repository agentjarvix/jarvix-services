import pg from "pg";
import { copyRegions, type RegionCopyResult } from "../../infrastructure/postgresql/catalog/copy-regions.ts";

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

/** Copies the regions from a previous catalog into this service's database. */
export async function runCopyRegions(): Promise<RegionCopyResult>
{
  const source = new pg.Pool({ connectionString: requiredVariable("CITIES_COPY_SOURCE_DATABASE_URL") });
  const target = new pg.Pool({ connectionString: requiredVariable("CITIES_DATABASE_URL") });
  try
  {
    return await copyRegions(source, target);
  }
  finally
  {
    await Promise.all([source.end(), target.end()]);
  }
}
