import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import pino from "pino";
import { financesMcpHttpServer } from "../../infrastructure/mcp/finances-mcp-server.ts";
import { PostgreSqlFinances } from "../../infrastructure/postgresql/finance/postgresql-finances.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { XlsxWriter } from "../../infrastructure/spreadsheet/xlsx-writer.ts";
import { S3ReceiptStorage } from "../../infrastructure/storage/s3-receipt-storage.ts";

function requiredVariable(name: string): string
{
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
}

function optionalVariable(name: string): string | undefined
{
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function positiveInteger(name: string, fallback: number): number
{
  const value = Number(optionalVariable(name) ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

/**
 * Answers the MCP door at /mcp for the Runtime and at /mcp/application for the applications, as a process of its own. It checks
 * each access against the provider's keys. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "finances-mcp", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = new pg.Pool({ connectionString: requiredVariable("FINANCES_DATABASE_URL"), max: 5 });
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  const server = financesMcpHttpServer({
    verify: createAccessVerifier({
      issuer: requiredVariable("FINANCES_ACCESS_ISSUER"),
      audience: requiredVariable("FINANCES_ACCESS_AUDIENCE"),
      jwksUri: requiredVariable("FINANCES_ACCESS_JWKS_URI"),
    }),
    trustedClients: new Set(
      requiredVariable("FINANCES_TRUSTED_CLIENTS").split(",").map((client) => client.trim()),
    ),
    log: (size) => logger.info(size, "tool result"),
    repository: new PostgreSqlFinances(database),
    storage: new S3ReceiptStorage({
      endpoint: requiredVariable("FINANCES_RECEIPTS_ENDPOINT"),
      bucket: requiredVariable("FINANCES_RECEIPTS_BUCKET"),
      accessKeyId: requiredVariable("FINANCES_RECEIPTS_ACCESS_KEY_ID"),
      secretAccessKey: requiredVariable("FINANCES_RECEIPTS_SECRET_ACCESS_KEY"),
    }),
    spreadsheets: new XlsxWriter(),
    now: () => new Date(),
    fileLimitBytes: positiveInteger("FINANCES_FILE_LIMIT_BYTES", 25 * 1024 * 1024),
  });
  await new Promise<void>((resolve) => server.listen(positiveInteger("FINANCES_PORT", 3000), resolve));
  logger.info("listening");
  await new Promise<void>((resolve) => shutdown.addEventListener("abort", () => resolve(), { once: true }));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
}
