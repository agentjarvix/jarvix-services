// Generates the module's database types from the migrated schema.
// Usage: pnpm database:types            regenerate the types
//        pnpm database:types --verify   fail when the committed types are outdated
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDatabaseEnvironment } from "../support/database-environment.ts";
import { setup as startPostgresql } from "../support/postgresql-test-service.ts";

const outputFile = fileURLToPath(
  new URL("../../../src/infrastructure/postgresql/generated/database.ts", import.meta.url),
);
const verify = process.argv.includes("--verify");

// Like a test run, the script starts its own PostgreSQL unless one is configured.
const stopPostgresql = await startPostgresql();
const environment = await startDatabaseEnvironment();
try
{
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "kysely-codegen",
      "--dialect=postgres",
      `--url=${environment.connectionUrl("reminders_owner")}`,
      `--out-file=${outputFile}`,
      "--include-pattern=services_reminders.*",
      "--default-schema=services_reminders",
      "--exclude-pattern=services_reminders.flyway_schema_history",
      "--camel-case",
      "--numeric-parser=string",
      ...(verify ? ["--verify"] : []),
    ],
    { stdio: "inherit" },
  );
  process.exitCode = result.status ?? 1;
}
finally
{
  await environment.stop();
  await stopPostgresql?.();
}
