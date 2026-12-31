import * as Sentry from "@sentry/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { errorLog } from "../src/application/configurations/error-log.ts";
import { reportError, startErrorReports } from "../src/infrastructure/sentry/error-reports.ts";
import { runProgram, SentryServer } from "./support/sentry-server.ts";

let sentry: SentryServer;
let dsn: string;

beforeEach(async () =>
{
  sentry = new SentryServer();
  dsn = await sentry.open();
});

afterEach(async () =>
{
  await Sentry.close();
  await sentry.close();
});

/** What a person sent, in every place where an error may carry it. */
function failure(): Error
{
  const database = Object.assign(new Error("invalid input syntax for type uuid: \"ana@example.test\""), {
    code: "22P02",
    detail: "Key (title)=(Buscar o exame da Ana) already exists",
    parameters: ["Buscar o exame da Ana"],
  });
  return Object.assign(new TypeError("Refused: Buscar o exame da Ana", { cause: database }), {
    code: "23505",
    request: { headers: { authorization: "Bearer my-access" } },
  });
}

/** The report without the lines of the source around each frame, which here are this test's own, with what it looks for. */
function withoutSource(report: string): string
{
  const lines = new Set(["pre_context", "context_line", "post_context"]);
  return report.trim().split("\n")
    .map((part) =>
      JSON.stringify(JSON.parse(part, (key, value: unknown) => lines.has(key) ? undefined : value))
    )
    .join("\n");
}

it("sends an error with where it happened, and nothing of the call", async () =>
{
  startErrorReports("coding-serve", { SENTRY_DSN: dsn, NODE_ENV: "production" });
  Sentry.setUser({ email: "ana@example.test" });
  Sentry.addBreadcrumb({ message: "Buscar o exame da Ana" });
  reportError(failure(), { operation: "A work could not be settled" });
  await Sentry.flush(2_000);
  expect(sentry.received).toHaveLength(1);
  const report = sentry.received[0] ?? "";
  for (
    const told of [
      "TypeError",
      "\"operation\":\"A work could not be settled\"",
      "\"code\":\"23505\"",
      "error-reports.test.ts",
    ]
  )
  {
    expect(report).toContain(told);
  }
  const event = withoutSource(report);
  for (const secret of [
    "ana@",
    "exame",
    "my-access",
    "uuid",
    "authorization",
    "breadcrumbs",
    "\"user\"",
    "\"request\"",
  ])
  {
    expect(event).not.toContain(secret);
  }
});

it.each([
  ["without an address", {}, "production"],
  ["with an empty address", { SENTRY_DSN: " " }, "production"],
  ["outside production", null, "test"],
])("sends nothing %s", async (_case, address, environment) =>
{
  startErrorReports("coding-serve", { ...(address ?? { SENTRY_DSN: dsn }), NODE_ENV: environment });
  expect(Sentry.isInitialized()).toBe(false);
  expect(reportError(failure(), { operation: "A call failed" })).toMatch(/^[0-9a-f]{32}$/u);
  await Sentry.flush(100);
  expect(sentry.received).toEqual([]);
});

it("sends the error that ends the program, which ends the same with Sentry and without it", async () =>
{
  const [reported, silent] = await Promise.all([
    runProgram("serve", { NODE_ENV: "production", SENTRY_DSN: dsn, SENTRY_RELEASE: "abc123" }),
    runProgram("serve", { NODE_ENV: "production" }),
  ]);
  for (const ended of [reported, silent])
  {
    expect(ended.code).toBe(1);
    expect(ended.output).toContain("CODING_PLACES");
  }
  expect(sentry.received).toHaveLength(1);
  expect(sentry.received[0]).toContain("\"release\":\"abc123\"");
  expect(sentry.received[0]).toContain("\"server_name\":\"coding-serve\"");
});

/** A port that nobody uses. */
async function freePort(): Promise<string>
{
  const server = new SentryServer();
  const { port } = new URL(await server.open());
  await server.close();
  return port;
}

it("sends an error that the service only logs, since it goes on after it", async ({ onTestFinished }) =>
{
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const nowhere = "http://127.0.0.1:1";
  const names = ["ACCESS_ISSUER", "ACCESS_AUDIENCE", "ACCESS_JWKS_URI", "STORAGE_ENDPOINT", "RUNTIME_URL"];
  const running = runProgram("serve", {
    NODE_ENV: "production",
    SENTRY_DSN: dsn,
    ...Object.fromEntries([
      ...names,
      "TRUSTED_CLIENTS",
      "STORAGE_BUCKET",
      "STORAGE_ACCESS_KEY_ID",
      "STORAGE_SECRET_ACCESS_KEY",
      "RUNTIME_KEY_FILE",
      "COMPUTER_NAMESPACE",
      "COMPUTER_IMAGE",
      "COMPUTER_RUNTIME_CLASS",
      "COMPUTER_CPU",
      "COMPUTER_DOOR_URL",
      "COMPUTER_CLOSED_URL",
    ].map((name) => [`CODING_${name}`, nowhere])),
    CODING_DATABASE_URL: "postgres://coding:my-password@127.0.0.1:1/jarvix",
    CODING_PLACES: "1",
    CODING_TENANT_MOST: "1",
    CODING_LONGEST_WAIT_MINUTES: "1",
    CODING_COMPUTER_MEMORY_MB: "1",
    CODING_COMPUTER_FILES_MB: "2",
    CODING_PORT: await freePort(),
    CODING_COMPUTER_PORT: await freePort(),
  }, stop.signal);
  await expect.poll(() => sentry.received.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
  stop.abort();
  const { output } = await running;
  expect(output).toContain("The line could not be looked at");
  const reports = sentry.received.join("\n");
  expect(reports).toContain("\"operation\":\"The line could not be looked at\"");
  expect(reports).toContain("\"code\":\"ECONNREFUSED\"");
  expect(withoutSource(reports)).not.toContain("my-password");
});

it("logs every error, and reports what goes on failing once a minute", () =>
{
  const written: object[] = [];
  let time = 0;
  const log = errorLog({
    write: (fields) => written.push(fields),
    report: (_error, operation) => `report of ${operation}`,
    now: () => time,
  });
  const error = new Error("The value +55 20 08000-0001 was refused");
  log("one", error, "work");
  log("one", error);
  log("other", error);
  log("one", new TypeError("a bug"));
  time = 60_000;
  log("one", error);
  expect(written).toEqual([
    { error: "Error", workId: "work", report: "report of one" },
    { error: "Error" },
    { error: "Error", report: "report of other" },
    { error: "TypeError", report: "report of one" },
    { error: "Error", report: "report of one" },
  ]);
  expect(JSON.stringify(written)).not.toContain("98000");
});
