import * as Sentry from "@sentry/node";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect, it, type TestContext } from "vitest";
import { ProviderToolRefusal } from "../src/application/providers/provider-tools-contract.ts";
import { answered } from "../src/infrastructure/mcp/provider-tools-registration.ts";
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
  startErrorReports("providers-serve", { SENTRY_DSN: dsn, NODE_ENV: "production" });
  Sentry.setUser({ email: "ana@example.test" });
  Sentry.addBreadcrumb({ message: "Buscar o exame da Ana" });
  const error = failure();
  await expect(answered(() => undefined, "provider_search", () => Promise.reject(error))).rejects.toBe(error);
  await Sentry.flush(2_000);
  expect(sentry.received).toHaveLength(1);
  const report = sentry.received[0] ?? "";
  for (
    const told of ["TypeError", "\"tool\":\"provider_search\"", "\"code\":\"23505\"", "error-reports.test.ts"]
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

it("sends nothing when a tool refuses a call, which is its answer", async () =>
{
  startErrorReports("providers-serve", { SENTRY_DSN: dsn, NODE_ENV: "production" });
  const refuse = (): Promise<never> => Promise.reject(new ProviderToolRefusal("This call names no person."));
  expect(await answered(() => undefined, "provider_search", refuse)).toMatchObject({ isError: true });
  await Sentry.flush(100);
  expect(sentry.received).toEqual([]);
});

it.each([
  ["without an address", {}, "production"],
  ["with an empty address", { SENTRY_DSN: " " }, "production"],
  ["outside production", null, "test"],
])("sends nothing %s", async (_case, address, environment) =>
{
  startErrorReports("providers-serve", { ...(address ?? { SENTRY_DSN: dsn }), NODE_ENV: environment });
  expect(Sentry.isInitialized()).toBe(false);
  expect(reportError(failure(), { tool: "provider_search" })).toMatch(/^[0-9a-f]{32}$/u);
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
    expect(ended.output).toContain("PROVIDERS_DATABASE_URL is required");
  }
  expect(sentry.received).toHaveLength(1);
  expect(sentry.received[0]).toContain("\"release\":\"abc123\"");
  expect(sentry.received[0]).toContain("\"server_name\":\"providers-serve\"");
});

/** An Elasticsearch with nothing but the alias that the load looks for when it starts. */
async function elasticsearch(onTestFinished: TestContext["onTestFinished"]): Promise<string>
{
  let index = "";
  const server = createServer((request, response) =>
  {
    index = /^\/_index_template\/(.+)$/u.exec(request.url ?? "")?.[1] ?? index;
    response.end(JSON.stringify({ [index]: {} }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("There is no port");
  return `http://127.0.0.1:${String(address.port)}`;
}

it("sends an error that the load only logs, since the load goes on after it", async ({ onTestFinished }) =>
{
  const stop = new AbortController();
  const nowhere = "127.0.0.1:1";
  const running = runProgram("load", {
    NODE_ENV: "production",
    SENTRY_DSN: dsn,
    PROVIDERS_LOADER_DATABASE_URL: `postgres://loader:my-password@${nowhere}/jarvix`,
    PROVIDERS_ELASTICSEARCH_URL: await elasticsearch(onTestFinished),
    PROVIDERS_CITIES_MCP_URL: `http://${nowhere}/mcp/platform`,
    PROVIDERS_CITIES_PLATFORM_ID: "providers",
    PROVIDERS_CITIES_TENANT_ID: "providers-customer",
    PROVIDERS_CITIES_AGENT_ID: "providers",
    PROVIDERS_ACCESS_TOKEN_URL: `http://${nowhere}/token`,
    PROVIDERS_ACCESS_CLIENT_ID: "providers",
    PROVIDERS_ACCESS_CLIENT_SECRET: "my-secret",
  }, stop.signal);
  await expect.poll(() => sentry.received.length, { timeout: 30_000 }).toBeGreaterThan(0);
  stop.abort();
  const { output } = await running;
  expect(output).toContain("overture_load_due_failed");
  const report = sentry.received.join("\n");
  expect(report).toContain("\"event\":\"overture_load_due_failed\"");
  expect(report).toContain("\"code\":\"ECONNREFUSED\"");
  expect(report).not.toMatch(/my-password|my-secret/u);
});
