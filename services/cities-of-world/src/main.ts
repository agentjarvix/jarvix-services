import pg from "pg";
import { copyRegions } from "./infrastructure/postgresql/catalog/copy-regions.ts";

/** One program, one command per kind of work: each runs as a process of its own with the same code. */
const command = process.argv[2];

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

if (command === "copy-regions")
{
  const source = new pg.Pool({ connectionString: requiredVariable("CITIES_COPY_SOURCE_DATABASE_URL") });
  const target = new pg.Pool({ connectionString: requiredVariable("CITIES_DATABASE_URL") });
  try
  {
    const result = await copyRegions(source, target);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
  finally
  {
    await Promise.all([source.end(), target.end()]);
  }
}
else
{
  throw new Error(`Unknown command ${String(command)}; known commands: copy-regions`);
}
