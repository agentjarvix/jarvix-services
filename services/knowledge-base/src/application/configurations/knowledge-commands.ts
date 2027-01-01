import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import pino from "pino";
import {
  DoclingPdfConversion,
  DoclingRequestOptionsSchema,
} from "../../infrastructure/docling/docling-pdf-conversion.ts";
import { knowledgeMcpHttpServer } from "../../infrastructure/mcp/knowledge-mcp-server.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { PostgreSqlKnowledge } from "../../infrastructure/postgresql/knowledge/postgresql-knowledge.ts";
import { lastingPool } from "../../infrastructure/postgresql/lasting-connections.ts";
import { PostgreSqlConversionLock } from "../../infrastructure/postgresql/postgresql-conversion-lock.ts";
import { pageFromBrowser } from "../../infrastructure/web/browser-page-fetch.ts";
import { createClientCredentialsToken } from "../../infrastructure/web/client-credentials-token.ts";
import {
  fetchPublic,
  pageLimits,
  type PublicFetchLimits,
  systemDependencies,
} from "../../infrastructure/web/public-fetcher.ts";
import { fetchUpload } from "../../infrastructure/web/upload-fetch.ts";
import { WebBrowserClient } from "../../infrastructure/web/web-browser-client.ts";
import { checkDueSources, checkSettings } from "../sources/check-pass.ts";
import type { FileDependencies } from "../sources/file-reader.ts";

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
 * Answers the MCP door at /mcp for the Runtime and for the platforms, as a process of its own. It checks each access
 * against the provider's keys. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "knowledge-base-mcp", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = lastingPool(requiredVariable("KNOWLEDGE_DATABASE_URL"), 5);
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
    uploadHost: optionalVariable("KNOWLEDGE_UPLOAD_HOST") ?? null,
  });
  await new Promise<void>((resolve) => server.listen(positiveInteger("KNOWLEDGE_PORT", 3000), resolve));
  logger.info("listening");
  await new Promise<void>((resolve) => shutdown.addEventListener("abort", () => resolve(), { once: true }));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
}

/**
 * Reads the sites that are due, as a process of its own: one pass after another, with a pause between them, until it is
 * stopped. Several of these may run at once, because a pass takes a site only when no other has it.
 */
export async function runCheck(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "knowledge-base-check", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const pool = new pg.Pool({ connectionString: requiredVariable("KNOWLEDGE_DATABASE_URL"), max: 3 });
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  const knowledge = new PostgreSqlKnowledge(database);
  const settings = checkSettings({
    maxPages: positiveInteger("KNOWLEDGE_CHECK_MAX_PAGES", 200),
    deadlineSeconds: positiveInteger("KNOWLEDGE_CHECK_DEADLINE_SECONDS", 900),
    pauseMilliseconds: positiveInteger("KNOWLEDGE_CHECK_PAUSE_MILLISECONDS", 500),
    sourcesPerScope: positiveInteger("KNOWLEDGE_CHECK_SOURCES_PER_TENANT", 3),
    retrySeconds: positiveInteger("KNOWLEDGE_CHECK_RETRY_SECONDS", 3600),
    resumeSeconds: positiveInteger("KNOWLEDGE_SITE_RESUME_SECONDS", 300),
    roundMax: positiveInteger("KNOWLEDGE_SITE_ROUND_MAX", 5000),
    groupIdlePages: positiveInteger("KNOWLEDGE_SITE_GROUP_IDLE_PAGES", 50),
    newTextCharacters: positiveInteger("KNOWLEDGE_SITE_NEW_TEXT_CHARACTERS", 200),
    fileMaxPages: positiveInteger("KNOWLEDGE_FILE_MAX_PAGES", 200),
    siteFilesMax: positiveInteger("KNOWLEDGE_SITE_FILES_MAX", 300),
    filesPerScope: positiveInteger("KNOWLEDGE_CHECK_FILES_PER_TENANT", 1),
    filePauseSeconds: positiveInteger("KNOWLEDGE_FILE_PAUSE_SECONDS", 10),
  });
  const fileLimits: PublicFetchLimits = {
    maxBytes: positiveInteger("KNOWLEDGE_FILE_MAX_BYTES", 25 * 1024 * 1024),
    timeoutMs: 120_000,
    maxRedirects: pageLimits.maxRedirects,
  };
  // Docling is the one that the rest of Jarvix reads PDFs with, shared with them: without its address, a file is a
  // problem that says so. The lock keeps every `check` process, whatever their number, to one conversion at a time.
  const doclingUrl = optionalVariable("KNOWLEDGE_DOCLING_URL");
  const docling = doclingUrl === undefined ? null : new DoclingPdfConversion({
    url: doclingUrl,
    apiKey: requiredVariable("KNOWLEDGE_DOCLING_API_KEY"),
    timeoutMs: positiveInteger("KNOWLEDGE_DOCLING_TIMEOUT_SECONDS", 300) * 1000,
    options: DoclingRequestOptionsSchema.parse({}),
  });
  const uploadHost = optionalVariable("KNOWLEDGE_UPLOAD_HOST") ?? null;
  const files: FileDependencies = {
    fetchFile: (address) => fetchPublic(address, fileLimits, {}, systemDependencies),
    convert: docling === null
      ? null
      : (file, signal, lastPage, contentType, firstPage) =>
        docling.pdfToMarkdown(file, signal, lastPage, contentType, firstPage),
    fetchUpload: (link) => fetchUpload(link, uploadHost, fileLimits),
    signal: shutdown,
    lock: new PostgreSqlConversionLock(pool),
  };
  // The Web Browser draws the pages that come almost empty the simple way. Without its address a site is only read the
  // simple way, and says so when a page comes empty.
  const browserUrl = optionalVariable("KNOWLEDGE_BROWSER_URL");
  const browser = browserUrl === undefined ? null : new WebBrowserClient(new URL(browserUrl), {
    accessToken: createClientCredentialsToken({
      tokenUrl: new URL(requiredVariable("KNOWLEDGE_BROWSER_TOKEN_URL")),
      clientId: requiredVariable("KNOWLEDGE_BROWSER_CLIENT_ID"),
      clientSecret: requiredVariable("KNOWLEDGE_BROWSER_CLIENT_SECRET"),
      audience: requiredVariable("KNOWLEDGE_BROWSER_AUDIENCE"),
      timeoutMs: 10_000,
    }),
  });
  const interval = positiveInteger("KNOWLEDGE_CHECK_INTERVAL_SECONDS", 30) * 1000;
  while (!shutdown.aborted)
  {
    const result = await checkDueSources(
      knowledge,
      settings,
      {
        fetchPage: (address) => fetchPublic(address, pageLimits, {}, systemDependencies),
        renderPage: browser === null
          ? null
          : (scope, address) => pageFromBrowser((page) => browser.openPage(scope, page, "SITE"), address),
        pause: (milliseconds) => sleep(milliseconds, undefined, { signal: shutdown }).catch(() => undefined),
        now: () => Date.now(),
        stopped: () => shutdown.aborted,
      },
      files,
      (scope, sourceId, error) =>
        logger.error(
          { platformId: scope.platformId, tenantId: scope.tenantId, sourceId, error },
          "check failed",
        ),
    ).catch((error: unknown) =>
    {
      logger.error({ error }, "pass failed");
      return null;
    });
    if (result !== null && result.sources > 0) logger.info(result, "checked");
    await sleep(interval, undefined, { signal: shutdown }).catch(() => undefined);
  }
  await pool.end();
}
