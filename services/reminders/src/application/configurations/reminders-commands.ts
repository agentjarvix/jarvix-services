import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import pino from "pino";
import { remindersMcpHttpServer } from "../../infrastructure/mcp/reminders-mcp-server.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { PostgreSqlReminders } from "../../infrastructure/postgresql/reminder/postgresql-reminders.ts";
import { copyReminders, type ReminderCopyResult } from "../../infrastructure/reminder-copy/copy-reminders.ts";
import { assertCopyTargetDiffersFromSource } from "../../infrastructure/reminder-copy/copy-target-guard.ts";
import {
  readReminderNoticeTargets,
  readWebhookInternalUrls,
  reminderNoticeSenderFor,
} from "../notices/reminder-notice-targets.ts";
import { sweepDueReminders } from "../notices/reminder-sweep.ts";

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

/** The store of a process and the pool it must end. */
interface ReminderStore
{
  readonly store: PostgreSqlReminders;
  readonly pool: pg.Pool;
}

function reminderStore(): ReminderStore
{
  const pool = new pg.Pool({ connectionString: requiredVariable("REMINDERS_DATABASE_URL"), max: 5 });
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  return { store: new PostgreSqlReminders(database), pool };
}

/**
 * Answers the MCP door at /mcp for the Runtime and for the applications, as a process of its own. It checks each access
 * against the provider's keys and never sweeps: the sweep is another process. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "reminders-mcp", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const { store, pool } = reminderStore();
  const server = remindersMcpHttpServer({
    verify: createAccessVerifier({
      issuer: requiredVariable("REMINDERS_ACCESS_ISSUER"),
      audience: requiredVariable("REMINDERS_ACCESS_AUDIENCE"),
      jwksUri: requiredVariable("REMINDERS_ACCESS_JWKS_URI"),
    }),
    trustedClients: new Set(
      requiredVariable("REMINDERS_TRUSTED_CLIENTS").split(",").map((client) => client.trim()),
    ),
    log: (size) => logger.info(size, "tool result"),
    reminders: store,
    now: () => new Date(),
    timeZone: optionalVariable("REMINDERS_TIME_ZONE") ?? "America/Sao_Paulo",
  });
  await new Promise<void>((resolve) => server.listen(positiveInteger("REMINDERS_PORT", 3000), resolve));
  logger.info("listening");
  await new Promise<void>((resolve) => shutdown.addEventListener("abort", () => resolve(), { once: true }));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
}

/**
 * Tells the application of the alerts that are due and keeps each notice until the application confirms it, as a
 * process of its own: the process that answers calls never waits on a webhook. It runs until it is stopped. The
 * target's secrets come from where the deployment keeps them, never from the code.
 */
export async function runSweep(shutdown: AbortSignal): Promise<void>
{
  const logger = pino({ name: "reminders-sweep", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const { store, pool } = reminderStore();
  const targets = await readReminderNoticeTargets(requiredVariable("REMINDERS_NOTICE_TARGETS_FILE"));
  const internalUrls = readWebhookInternalUrls(process.env["WEBHOOK_INTERNAL_URLS"]);
  // An application without a target is reported once, not at every pass.
  const reported = new Set<string>();
  const interval = positiveInteger("REMINDERS_SWEEP_INTERVAL_SECONDS", 30) * 1000;
  const limit = positiveInteger("REMINDERS_SWEEP_BATCH", 100);
  while (!shutdown.aborted)
  {
    const result = await sweepDueReminders(
      store,
      (applicationId) => reminderNoticeSenderFor(targets, applicationId, internalUrls),
      new Date(),
      limit,
      optionalVariable("REMINDERS_TIME_ZONE") ?? "America/Sao_Paulo",
      (scope, error) =>
        logger.error({ applicationId: scope.applicationId, tenantId: scope.tenantId, error }, "sweep failed"),
      (scope) =>
      {
        if (reported.has(scope.applicationId)) return;
        reported.add(scope.applicationId);
        logger.warn(
          { applicationId: scope.applicationId, tenantId: scope.tenantId },
          "no notice target for the application: its notices stay undelivered",
        );
      },
    );
    logger.debug({ scopes: result.scopes }, "sweep pass");
    if (result.notified > 0 || result.sent > 0)
    {
      logger.info({ notified: result.notified, sent: result.sent }, "swept");
    }
    await sleep(interval, undefined, { signal: shutdown }).catch(() => undefined);
  }
  await pool.end();
}

/**
 * Copies the Reminders and lists of a Jarvix that is still running into this service, for the application and the
 * tenant it is given. The source is only read. It never runs against production without its owner's approval; it can
 * run again, and then writes nothing that is already there. Run it with `dryRun` first: it counts and writes nothing.
 *
 * It refuses to start when the source and the target are the same database.
 */
export async function runCopyReminders(dryRun: boolean): Promise<ReminderCopyResult>
{
  const sourceUrl = requiredVariable("REMINDERS_COPY_SOURCE_DATABASE_URL");
  const targetUrl = requiredVariable("REMINDERS_DATABASE_URL");
  assertCopyTargetDiffersFromSource(sourceUrl, targetUrl);
  const logger = pino({ name: "reminders-copy", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const source = new pg.Pool({ connectionString: sourceUrl, max: 1 });
  const target = new pg.Pool({ connectionString: targetUrl, max: 1 });
  try
  {
    const result = await copyReminders(source, target, {
      applicationId: requiredVariable("REMINDERS_COPY_APPLICATION_ID"),
      tenantId: requiredVariable("REMINDERS_COPY_TENANT_ID"),
    }, dryRun);
    logger.info({ event: "reminders_copy_completed", ...result });
    return result;
  }
  finally
  {
    await Promise.all([source.end(), target.end()]);
  }
}
