import * as Sentry from "@sentry/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sized } from "../src/infrastructure/mcp/tool-result-size.ts";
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

it("sends the error of a tool with where it happened, and nothing of the call", async () =>
{
  startErrorReports("cities-of-world-serve", { SENTRY_DSN: dsn, NODE_ENV: "production" });
  Sentry.setUser({ email: "ana@example.test" });
  Sentry.addBreadcrumb({ message: "Buscar o exame da Ana" });
  const error = failure();
  await expect(sized(() => undefined, "find_city", () => Promise.reject(error))).rejects.toBe(error);
  await Sentry.flush(2_000);
  expect(sentry.received).toHaveLength(1);
  const report = sentry.received[0] ?? "";
  for (
    const told of ["TypeError", "\"tool\":\"find_city\"", "\"code\":\"23505\"", "error-reports.test.ts"]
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
  startErrorReports("cities-of-world-serve", { ...(address ?? { SENTRY_DSN: dsn }), NODE_ENV: environment });
  expect(Sentry.isInitialized()).toBe(false);
  expect(reportError(failure(), { tool: "find_city" })).toMatch(/^[0-9a-f]{32}$/u);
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
    expect(ended.output).toContain("CITIES_DATABASE_URL is required");
  }
  expect(sentry.received).toHaveLength(1);
  expect(sentry.received[0]).toContain("\"release\":\"abc123\"");
  expect(sentry.received[0]).toContain("\"server_name\":\"cities-of-world-serve\"");
});
