import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import pino from "pino";
import { remindersMcpHttpServer } from "../../infrastructure/mcp/reminders-mcp-server.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { lastingPool } from "../../infrastructure/postgresql/lasting-connections.ts";
import { PostgreSqlReminders } from "../../infrastructure/postgresql/reminder/postgresql-reminders.ts";
import { PostgreSqlRoutines } from "../../infrastructure/postgresql/routine/postgresql-routines.ts";
import { reportError, startErrorReports } from "../../infrastructure/sentry/error-reports.ts";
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
  readonly routines: PostgreSqlRoutines;
  readonly pool: pg.Pool;
}

function reminderStore(): ReminderStore
{
  const pool = lastingPool(requiredVariable("REMINDERS_DATABASE_URL"), 5);
  const database = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  return { store: new PostgreSqlReminders(database), routines: new PostgreSqlRoutines(database), pool };
}

/**
 * Answers the MCP door at /mcp for the Runtime and for the platforms, as a process of its own. It checks each access
 * against the provider's keys and never sweeps: the sweep is another process. It runs until it is stopped.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  startErrorReports("reminders-serve");
  const logger = pino({ name: "reminders-mcp", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const { store, routines, pool } = reminderStore();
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
    routines,
    maximumActiveRoutines: positiveInteger("ROUTINES_MAX_ACTIVE", 10),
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
 * Tells the platform of the alerts that are due and keeps each notice until the platform confirms it, as a
 * process of its own: the process that answers calls never waits on a webhook. It runs until it is stopped. The
 * target's secrets come from where the deployment keeps them, never from the code.
 */
export async function runSweep(shutdown: AbortSignal): Promise<void>
{
  startErrorReports("reminders-sweep");
  const logger = pino({ name: "reminders-sweep", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const { store, pool } = reminderStore();
  const targets = await readReminderNoticeTargets(requiredVariable("REMINDERS_NOTICE_TARGETS_FILE"));
  const internalUrls = readWebhookInternalUrls(process.env["WEBHOOK_INTERNAL_URLS"]);
  // A platform without a target is reported once, not at every pass.
  const reported = new Set<string>();
  const interval = positiveInteger("REMINDERS_SWEEP_INTERVAL_SECONDS", 30) * 1000;
  const limit = positiveInteger("REMINDERS_SWEEP_BATCH", 100);
  while (!shutdown.aborted)
  {
    const result = await sweepDueReminders(
      store,
      (platformId) => reminderNoticeSenderFor(targets, platformId, internalUrls),
      new Date(),
      limit,
      optionalVariable("REMINDERS_TIME_ZONE") ?? "America/Sao_Paulo",
      (scope, error) =>
      {
        const report = reportError(error, { operation: "sweep" });
        logger.error(
          { platformId: scope.platformId, tenantId: scope.tenantId, agentId: scope.agentId, report, error },
          "sweep failed",
        );
      },
      (scope) =>
      {
        if (reported.has(scope.platformId)) return;
        reported.add(scope.platformId);
        logger.warn(
          { platformId: scope.platformId, tenantId: scope.tenantId, agentId: scope.agentId },
          "no notice target for the platform: its notices stay undelivered",
        );
      },
    );
    logger.info({ scopes: result.scopes }, "sweep pass");
    if (result.notified > 0 || result.sent > 0)
    {
      logger.info({ notified: result.notified, sent: result.sent }, "swept");
    }
    await sleep(interval, undefined, { signal: shutdown }).catch(() => undefined);
  }
  await pool.end();
}
