import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { GenericContainer, Wait } from "testcontainers";

const flywayImage = "flyway/flyway:13.15.0-alpine";
const adminUrlVariable = "PROVIDERS_TEST_POSTGRES_URL";
const fileDatabasePrefix = "providers_t_";
const templateDatabasePrefix = "providers_tpl_";
/** A file database older than this belongs to a run that never dropped it. */
const staleFileDatabaseSeconds = 6 * 60 * 60;
/** Serializes template creation and copies across runs sharing one PostgreSQL. */
const provisioningLock = 734_190_221;
/** How long a stopping file waits for its own closed pools' backends to exit before the drop terminates them. */
const connectionExitMs = 5_000;

const rolesDirectory = fileURLToPath(new URL("../roles", import.meta.url));
const migrationsDirectory = fileURLToPath(new URL("../migrations", import.meta.url));

/** The owner URL is a disposable platform login assuming the non-login owner role. */
export type DatabaseRole =
  | "providers_owner"
  | "providers"
  | "providers_loader_login"
  | "providers_catalog_writer_login";

export interface DatabaseEnvironment
{
  connectionUrl(role: DatabaseRole): string;
  stop(): Promise<void>;
}

export interface EmptyDatabase
{
  readonly url: string;
  stop(): Promise<void>;
}

interface TestRolePasswords
{
  readonly providers: string;
  readonly providers_loader_login: string;
  readonly providers_catalog_writer_login: string;
  readonly jarvix_admin: string;
}

interface DatabaseNameRow
{
  readonly datname: string;
}

interface ConnectionCountRow
{
  readonly connections: number;
}

/** Flyway arguments shared by tests, type generation, and local Compose. */
export function flywayArguments(jdbcUrl: string, user: string, password: string): readonly string[]
{
  const connection = new URL(jdbcUrl.replace(/^jdbc:/u, ""));
  connection.searchParams.set("options", "-c role=providers_owner");
  return [
    `-url=jdbc:${connection.href}`,
    `-user=${user}`,
    `-password=${password}`,
    "-schemas=services_providers",
    "-defaultSchema=services_providers",
    "-createSchemas=false",
    "-locations=filesystem:/flyway/migrations",
    "-failOnMissingLocations=true",
    "-validateMigrationNaming=true",
  ];
}

/** The administrator login of the PostgreSQL the run shares: configured, or started by the run's global setup. */
function administratorUrl(): URL
{
  const value = process.env[adminUrlVariable];
  if (value === undefined || value.trim() === "")
  {
    throw new Error(
      `${adminUrlVariable} is required: the test project starts its PostgreSQL in its global setup, or set it to a running server`,
    );
  }
  return new URL(value);
}

function rolePasswords(): TestRolePasswords
{
  return {
    providers: process.env["PROVIDERS_TEST_POSTGRES_PROVIDERS_PASSWORD"] ?? "providers",
    providers_loader_login: process.env["PROVIDERS_TEST_POSTGRES_LOADER_PASSWORD"]
      ?? "providers_loader_login",
    providers_catalog_writer_login: process.env["PROVIDERS_TEST_POSTGRES_CATALOG_WRITER_PASSWORD"]
      ?? "providers_catalog_writer_login",
    jarvix_admin: process.env["PROVIDERS_TEST_POSTGRES_MIGRATOR_PASSWORD"] ?? "jarvix_admin",
  };
}

function databaseUrl(administrator: URL, database: string): URL
{
  const url = new URL(administrator.href);
  url.pathname = `/${database}`;
  return url;
}

/** A template is migrated once for one exact set of migrations and access grants. */
function templateDatabaseName(upToVersion: string | undefined): string
{
  const digest = createHash("sha256");
  digest.update(`up to ${upToVersion ?? "the last"}`);
  for (const name of readdirSync(migrationsDirectory).sort())
  {
    digest.update(name).update(readFileSync(`${migrationsDirectory}/${name}`));
  }
  digest.update(readFileSync(`${rolesDirectory}/application-access.sql`));
  return templateDatabasePrefix + digest.digest("hex").slice(0, 16);
}

function literal(value: string): string
{
  return `'${value.replaceAll("'", "''")}'`;
}

/** The disposable test logins exist once per server; an existing login keeps its password. */
async function ensureRoles(admin: pg.Client, passwords: TestRolePasswords): Promise<void>
{
  const roles = new Map([["providers_owner", "NOLOGIN"]]);
  for (const [login, password] of Object.entries(passwords))
  {
    roles.set(login, `LOGIN PASSWORD ${literal(String(password))}`);
  }
  for (const [role, login] of roles)
  {
    const existing = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (existing.rows.length > 0) continue;
    await admin.query(`CREATE ROLE ${role} ${login} NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
  }
}

/** Database-level grants are not copied from a template, so every Providers database receives them. */
async function grantDatabase(admin: pg.Client, database: string): Promise<void>
{
  await admin.query(`ALTER DATABASE "${database}" OWNER TO jarvix_admin`);
  const logins = "providers, providers_catalog_writer_login, providers_loader_login, jarvix_admin";
  await admin.query(`REVOKE CREATE ON DATABASE "${database}" FROM PUBLIC, ${logins}`);
  await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO ${logins}`);
  // A login's search_path for one database is a database-level setting, so a copy of the template has to receive it.
  for (const login of ["providers", "providers_catalog_writer_login", "providers_loader_login"])
  {
    await admin.query(
      `ALTER ROLE ${login} IN DATABASE "${database}" SET search_path = services_providers, public`,
    );
  }
  // Disposable test databases need no commit durability; waiting on a shared host's WAL fsync slows the tests.
  await admin.query(`ALTER DATABASE "${database}" SET synchronous_commit = off`);
}

/** The one-shot wait fails the start when Flyway exits with a non-zero code. */
async function migrate(
  administrator: URL,
  database: string,
  password: string,
  upToVersion: string | undefined,
): Promise<void>
{
  const migrationOutput: string[] = [];
  const target = databaseUrl(administrator, database);
  // The host network reaches the server at the address the test process uses, whether Docker is local or remote.
  const migration = await new GenericContainer(flywayImage)
    .withNetworkMode("host")
    .withLogConsumer((output) =>
    {
      output.on("data", (chunk: Buffer) => migrationOutput.push(chunk.toString()));
      output.on("err", (chunk: Buffer) => migrationOutput.push(chunk.toString()));
    })
    .withCopyDirectoriesToContainer([{ source: migrationsDirectory, target: "/flyway/migrations" }])
    .withCommand([
      ...flywayArguments(
        `jdbc:postgresql://${target.host}${target.pathname}`,
        "jarvix_admin",
        password,
      ),
      ...(upToVersion === undefined ? [] : [`-target=${upToVersion}`]),
      "migrate",
    ])
    .withWaitStrategy(Wait.forOneShotStartup())
    .start().catch((error: unknown) =>
    {
      throw new Error(`Platform database migration failed:\n${migrationOutput.join("")}`, {
        cause: error,
      });
    });
  // The exited one-shot container would otherwise stay on the Docker host until the shared Ryuk session ends.
  await migration.stop();
}

/** The migrated template with the schema-level access every Providers database starts from. */
async function ensureTemplate(
  admin: pg.Client,
  administrator: URL,
  template: string,
  migratorPassword: string,
  upToVersion: string | undefined,
): Promise<void>
{
  const existing = await admin.query<DatabaseNameRow>("SELECT datname FROM pg_database WHERE datname = $1", [
    template,
  ]);
  if (existing.rows.length > 0) return;
  await admin.query(`CREATE DATABASE "${template}"`);
  try
  {
    await grantDatabase(admin, template);
    const schemaAccess = new pg.Client({ connectionString: databaseUrl(administrator, template).href });
    await schemaAccess.connect();
    try
    {
      // The access script names no database, so the template receives the same schema-level access as production.
      await schemaAccess.query(readFileSync(`${rolesDirectory}/application-access.sql`, "utf8"));
    }
    finally
    {
      await schemaAccess.end();
    }
    await migrate(administrator, template, migratorPassword, upToVersion);
  }
  catch (error)
  {
    await admin.query(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
    throw error;
  }
}

/** File databases a crashed run never dropped; a recent one may still belong to a running suite. */
async function sweepStaleDatabases(admin: pg.Client): Promise<void>
{
  const now = Math.floor(Date.now() / 1000);
  const rows = await admin.query<DatabaseNameRow>("SELECT datname FROM pg_database WHERE datname LIKE $1", [
    fileDatabasePrefix + "%",
  ]);
  for (const { datname } of rows.rows)
  {
    const created = Number(/^providers_t_(\d+)_/u.exec(datname)?.[1]);
    if (Number.isFinite(created) && now - created > staleFileDatabaseSeconds)
    {
      await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    }
  }
}

/** An empty database on the server the run shares, for what a library creates by itself; the URL is an administrator's. */
export async function startEmptyDatabase(): Promise<EmptyDatabase>
{
  const administrator = administratorUrl();
  const database = `${fileDatabasePrefix}${String(Math.floor(Date.now() / 1000))}_${
    randomBytes(4).toString("hex")
  }`;
  const command = async (sql: string): Promise<void> =>
  {
    const admin = new pg.Client({ connectionString: databaseUrl(administrator, "postgres").href });
    await admin.connect();
    await admin.query(sql).finally(() => admin.end());
  };
  await command(`CREATE DATABASE "${database}"`);
  return {
    url: databaseUrl(administrator, database).href,
    stop: () => command(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`),
  };
}

/**
 * A PostgreSQL database of its own for this test file, on the server the run shares: a copy of the
 * template migrated once per migration set, dropped when the file stops. With `upToVersion`, the migrations stop at
 * that version: a migration is tried on a database that holds the rows of the version before it.
 */
export async function startDatabaseEnvironment(upToVersion?: string): Promise<DatabaseEnvironment>
{
  const administrator = administratorUrl();
  const passwords = rolePasswords();
  const template = templateDatabaseName(upToVersion);
  const database = `${fileDatabasePrefix}${String(Math.floor(Date.now() / 1000))}_${
    randomBytes(4).toString("hex")
  }`;
  const admin = new pg.Client({ connectionString: databaseUrl(administrator, "postgres").href });
  await admin.connect();
  try
  {
    await admin.query("SELECT pg_advisory_lock($1)", [provisioningLock]);
    try
    {
      await ensureRoles(admin, passwords);
      await sweepStaleDatabases(admin);
      await ensureTemplate(admin, administrator, template, passwords.jarvix_admin, upToVersion);
      await admin.query(`CREATE DATABASE "${database}" TEMPLATE "${template}"`);
      await grantDatabase(admin, database);
    }
    finally
    {
      await admin.query("SELECT pg_advisory_unlock($1)", [provisioningLock]);
    }
  }
  finally
  {
    await admin.end();
  }
  return {
    connectionUrl: (role) =>
    {
      const connection = databaseUrl(administrator, database);
      if (role === "providers_owner")
      {
        connection.searchParams.set(
          "options",
          "-c role=providers_owner -c search_path=services_providers,public",
        );
      }
      else
      {
        connection.username = role;
        connection.password = passwords[role];
      }
      return connection.href;
    },
    stop: async () =>
    {
      const cleanup = new pg.Client({ connectionString: databaseUrl(administrator, "postgres").href });
      await cleanup.connect();
      try
      {
        // pg-pool resolves end() before its backends exit. Dropping with FORCE would terminate them, and a pool
        // without an error listener would report that 57P01 FATAL as an uncaught error, so wait for them first.
        const deadline = Date.now() + connectionExitMs;
        while (
          Date.now() < deadline
          && (await cleanup.query<ConnectionCountRow>(
            "SELECT count(*)::int AS connections FROM pg_stat_activity WHERE datname=$1",
            [database],
          )).rows[0]?.connections !== 0
        )
        {
          await delay(50);
        }
        await cleanup.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      }
      finally
      {
        await cleanup.end();
      }
    },
  };
}
