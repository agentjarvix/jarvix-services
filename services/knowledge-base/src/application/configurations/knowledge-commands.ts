import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import pino from "pino";
import { knowledgeMcpHttpServer } from "../../infrastructure/mcp/knowledge-mcp-server.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { PostgreSqlKnowledge } from "../../infrastructure/postgresql/knowledge/postgresql-knowledge.ts";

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
 * Answers the MCP door at /mcp for the Runtime and for the applications, as a process of its own. It checks each access
 * against the provider's keys. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "knowledge-base-mcp", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = new pg.Pool({ connectionString: requiredVariable("KNOWLEDGE_DATABASE_URL"), max: 5 });
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  const server = knowledgeMcpHttpServer({
    verify: createAccessVerifier({
      issuer: requiredVariable("KNOWLEDGE_ACCESS_ISSUER"),
      audience: requiredVariable("KNOWLEDGE_ACCESS_AUDIENCE"),
      jwksUri: requiredVariable("KNOWLEDGE_ACCESS_JWKS_URI"),
    }),
    trustedClients: new Set(
      requiredVariable("KNOWLEDGE_TRUSTED_CLIENTS").split(",").map((client) => client.trim()),
    ),
    log: (size) => logger.info(size, "tool result"),
    knowledge: new PostgreSqlKnowledge(database),
  });
  await new Promise<void>((resolve) => server.listen(positiveInteger("KNOWLEDGE_PORT", 3000), resolve));
  logger.info("listening");
  await new Promise<void>((resolve) => shutdown.addEventListener("abort", () => resolve(), { once: true }));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
}
