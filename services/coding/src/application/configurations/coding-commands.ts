import { createAccessVerifier } from "@agentjarvix/sdk/access";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import type { Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import pino from "pino";
import { computerDoor } from "../../infrastructure/http/computer-door.ts";
import { workDoor } from "../../infrastructure/http/work-door.ts";
import { KubernetesComputers } from "../../infrastructure/kubernetes/kubernetes-computers.ts";
import type { DB } from "../../infrastructure/postgresql/generated/database.ts";
import { PostgreSqlLineBell } from "../../infrastructure/postgresql/postgresql-line-bell.ts";
import { PostgreSqlWorkLine } from "../../infrastructure/postgresql/postgresql-work-line.ts";
import { HttpRuntimeWorks } from "../../infrastructure/runtime/http-runtime-works.ts";
import { reportError, startErrorReports } from "../../infrastructure/sentry/error-reports.ts";
import { S3ObjectStorage } from "../../infrastructure/storage/s3-object-storage.ts";
import { lineSettings } from "../line/line-settings.ts";
import { serveLine } from "../line/serve-line.ts";
import { ComputerDesk } from "../work/computer-desk.ts";
import { beginWork, type RunWorkDependencies, serveSettling } from "../work/run-work.ts";
import { Works } from "../work/works.ts";
import { errorLog } from "./error-log.ts";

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

function positiveInteger(name: string, fallback?: number): number
{
  const value = Number(fallback === undefined ? requiredVariable(name) : optionalVariable(name) ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

/** Where Kubernetes leaves the access of a pod. */
const kubernetesAccess = "/var/run/secrets/kubernetes.io/serviceaccount/token";

function computers(): KubernetesComputers
{
  const imagePullSecret = optionalVariable("CODING_COMPUTER_IMAGE_PULL_SECRET");
  return new KubernetesComputers({
    apiUrl: optionalVariable("CODING_KUBERNETES_URL") ?? "https://kubernetes.default.svc",
    accessFile: optionalVariable("CODING_KUBERNETES_ACCESS_FILE") ?? kubernetesAccess,
    namespace: requiredVariable("CODING_COMPUTER_NAMESPACE"),
    image: requiredVariable("CODING_COMPUTER_IMAGE"),
    ...(imagePullSecret === undefined ? {} : { imagePullSecret }),
    runtimeClass: requiredVariable("CODING_COMPUTER_RUNTIME_CLASS"),
    doorUrl: requiredVariable("CODING_COMPUTER_DOOR_URL"),
    closedUrl: requiredVariable("CODING_COMPUTER_CLOSED_URL"),
    cpu: requiredVariable("CODING_COMPUTER_CPU"),
    memoryMb: positiveInteger("CODING_COMPUTER_MEMORY_MB"),
    filesMb: positiveInteger("CODING_COMPUTER_FILES_MB"),
  });
}

async function listen(server: Server, port: number): Promise<void>
{
  await new Promise<void>((resolve, reject) =>
  {
    server.once("error", reject);
    server.listen(port, resolve);
  });
}

async function close(server: Server): Promise<void>
{
  await new Promise<void>((resolve) =>
  {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
}

/**
 * Runs the service until it is stopped: the door of the applications, the door of the computers, the line and the
 * giving back of the results. Any number of pods does it at the same time, and none keeps anything of its own.
 */
export async function runServe(shutdown: AbortSignal): Promise<void>
{
  startErrorReports("coding-serve");
  const logger = pino({ name: "coding", level: optionalVariable("LOG_LEVEL") ?? "info" });
  const logError = errorLog({
    write: (fields, message) => logger.error(fields, message),
    report: (error, operation) => reportError(error, { operation }),
    now: Date.now,
  });
  const settings = lineSettings(process.env);
  const connectionString = requiredVariable("CODING_DATABASE_URL");
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on("error", (error) => logError("An idle connection to the database fell", error));
  const line = new PostgreSqlWorkLine(
    new Kysely<DB>({ dialect: new PostgresDialect({ pool }), plugins: [new CamelCasePlugin()] }),
  );
  const bell = new PostgreSqlLineBell(connectionString, logError);
  const storage = new S3ObjectStorage({
    endpoint: requiredVariable("CODING_STORAGE_ENDPOINT"),
    bucket: requiredVariable("CODING_STORAGE_BUCKET"),
    accessKeyId: requiredVariable("CODING_STORAGE_ACCESS_KEY_ID"),
    secretAccessKey: requiredVariable("CODING_STORAGE_SECRET_ACCESS_KEY"),
  });
  const runtime = new HttpRuntimeWorks({
    url: requiredVariable("CODING_RUNTIME_URL").replace(/\/+$/u, ""),
    keyFile: requiredVariable("CODING_RUNTIME_KEY_FILE"),
  });
  const running: RunWorkDependencies = {
    line,
    storage,
    computers: computers(),
    runtime,
    sleep: (milliseconds) => sleep(milliseconds),
    logError,
  };
  const fileLimitBytes = positiveInteger("CODING_FILE_LIMIT_MB", 50) * 1024 * 1024;
  const applications = workDoor({
    verify: createAccessVerifier({
      issuer: requiredVariable("CODING_ACCESS_ISSUER"),
      audience: requiredVariable("CODING_ACCESS_AUDIENCE"),
      jwksUri: requiredVariable("CODING_ACCESS_JWKS_URI"),
    }),
    trustedClients: new Set(
      requiredVariable("CODING_TRUSTED_CLIENTS").split(",").map((client) => client.trim()),
    ),
    works: new Works({ ...running, settings }),
    fileLimitBytes,
    logError,
  });
  const machines = computerDoor({
    // Half of what a computer holds, so that the next work has room for its own files.
    desk: new ComputerDesk(
      line,
      storage,
      positiveInteger("CODING_COMPUTER_FILES_MB") * 1024 * 1024 / 2,
    ),
    callModel: (token, body, signal) => runtime.callModel(token, body, signal),
    fileLimitBytes,
    logError,
  });
  await listen(applications, positiveInteger("CODING_PORT", 3000));
  await listen(machines, positiveInteger("CODING_COMPUTER_PORT", 3001));
  logger.info("listening");
  // What was begun is waited for, so that no place is taken for a computer that nobody starts.
  const beginning = new Set<Promise<void>>();
  await Promise.all([
    serveLine({
      line,
      bell,
      places: settings.places,
      begin: (request) =>
      {
        const begun = beginWork(running, request).finally(() => beginning.delete(begun));
        beginning.add(begun);
      },
      logError,
    }, shutdown),
    serveSettling(
      running,
      (milliseconds, signal) => sleep(milliseconds, undefined, { signal }).catch(() => undefined),
      shutdown,
    ),
  ]);
  await Promise.all(beginning);
  await Promise.all([close(applications), close(machines)]);
  await bell.close();
  await pool.end();
}
