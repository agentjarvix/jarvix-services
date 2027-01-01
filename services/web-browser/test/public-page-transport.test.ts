import { gzipSync } from "node:zlib";
import { beforeEach, expect, it, vi } from "vitest";
import { readPublicPage } from "../src/infrastructure/web/public-page-reader.ts";

interface FixtureResponse
{
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
  readonly stalled?: boolean;
}
interface FixtureRequest
{
  readonly hostname: string;
  readonly servername: string;
  readonly headers: Record<string, string>;
}
interface FixtureAddress
{
  address: string;
  family: number;
}
interface FixtureState
{
  addresses: FixtureAddress[];
  requests: FixtureRequest[];
  responses: FixtureResponse[];
  hang: boolean;
  dns: Promise<FixtureAddress[]> | null;
  destroyed: boolean;
}
const fixture = vi.hoisted((): FixtureState => ({
  addresses: [{ address: "8.8.8.8", family: 4 }],
  requests: [],
  responses: [],
  hang: false,
  dns: null,
  destroyed: false,
}));
vi.mock("node:dns/promises", () => ({ lookup: () => fixture.dns ?? Promise.resolve(fixture.addresses) }));
vi.mock("node:http", async () =>
{
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  return {
    default: {
      request: (options: FixtureRequest, callback: (response: unknown) => void) =>
      {
        fixture.requests.push(options);
        return Object.assign(new EventEmitter(), {
          end: () =>
          {
            if (fixture.hang) return;
            const item = fixture.responses.shift();
            if (item === undefined) throw new Error("Missing fixture response");
            const stream = item.stalled
              ? new Readable({
                read()
                {},
              })
              : Readable.from([item.body]);
            stream.on("close", () =>
            {
              fixture.destroyed = true;
            });
            const response = Object.assign(stream, {
              statusCode: item.status,
              headers: item.headers,
            });
            queueMicrotask(() => callback(response));
          },
        });
      },
    },
  };
});

vi.mock("node:https", async () => ({ default: (await import("node:http")).default }));

beforeEach(() =>
{
  fixture.addresses = [{ address: "8.8.8.8", family: 4 }];
  fixture.requests = [];
  fixture.responses = [];
  fixture.hang = false;
  fixture.dns = null;
  fixture.destroyed = false;
  vi.useRealTimers();
});

it("pins the validated address on each redirect and extracts compressed HTML", async () =>
{
  fixture.responses.push({
    status: 302,
    headers: { location: "http://second.example/path" },
    body: Buffer.from(""),
  });
  fixture.responses.push({
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" },
    body: gzipSync("<p>hello</p><script>hidden</script>"),
  });
  const result = await readPublicPage(
    "http://first.example/",
    { timeoutMs: 1000, maxBytes: 100, maxRedirects: 2 },
  );
  expect(result).toEqual({ text: "hello", failure: null });
  expect(fixture.requests.map((request) => [request.hostname, request.headers["host"]])).toEqual([
    ["8.8.8.8", "first.example"],
    ["8.8.8.8", "second.example"],
  ]);
});

it("says at each address that it is the agent of Jarvix, and names no browser", async () =>
{
  fixture.responses.push({
    status: 302,
    headers: { location: "http://second.example/" },
    body: Buffer.from(""),
  });
  fixture.responses.push({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("ok") });
  await readPublicPage("http://first.example/", { timeoutMs: 1000, maxBytes: 100, maxRedirects: 1 });
  const name = "JarvixAgent/1.0 (+https://agentjarvix.com/agent)";
  expect(fixture.requests.map((request) => request.headers["user-agent"])).toEqual([name, name]);
});

it("limits decoded bytes and gives no text", async () =>
{
  fixture.responses.push({
    status: 200,
    headers: { "content-type": "text/plain", "content-encoding": "gzip" },
    body: gzipSync("a".repeat(1000)),
  });
  await expect(
    readPublicPage(
      "http://first.example/",
      { timeoutMs: 1000, maxBytes: 10, maxRedirects: 1 },
    ),
  ).resolves.toEqual({ text: null, failure: "TOO_LARGE" });
});

it("blocks private DNS answers without opening a connection", async () =>
{
  fixture.addresses = [{ address: "127.0.0.1", family: 4 }];
  await expect(
    readPublicPage(
      "http://first.example/",
      { timeoutMs: 1000, maxBytes: 10, maxRedirects: 1 },
    ),
  ).resolves.toEqual({ text: null, failure: "BLOCKED" });
  expect(fixture.requests).toHaveLength(0);
});

it("times out a request that never returns", async () =>
{
  fixture.hang = true;
  vi.useFakeTimers();
  const result = readPublicPage(
    "http://first.example/",
    { timeoutMs: 50, maxBytes: 10, maxRedirects: 1 },
  );
  await vi.advanceTimersByTimeAsync(51);
  await expect(result).resolves.toEqual({ text: null, failure: "TIMEOUT" });
  vi.useRealTimers();
});

it("revalidates the destination on a redirect to a private address", async () =>
{
  fixture.responses.push({
    status: 302,
    headers: { location: "http://127.0.0.1/private" },
    body: Buffer.from(""),
  });
  await expect(
    readPublicPage(
      "http://first.example/",
      { timeoutMs: 1000, maxBytes: 100, maxRedirects: 2 },
    ),
  ).resolves.toEqual({ text: null, failure: "BLOCKED" });
  expect(fixture.requests).toHaveLength(1);
});

it("stops redirect loops at the configured limit", async () =>
{
  fixture.responses.push({ status: 302, headers: { location: "/again" }, body: Buffer.from("") });
  await expect(
    readPublicPage(
      "http://first.example/",
      { timeoutMs: 1000, maxBytes: 100, maxRedirects: 0 },
    ),
  ).resolves.toEqual({ text: null, failure: "REDIRECT_LIMIT" });
});

it("uses validated IP while preserving TLS hostname and host header", async () =>
{
  fixture.responses.push({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("ok") });
  await expect(
    readPublicPage(
      "https://example.org/path",
      { timeoutMs: 1000, maxBytes: 100, maxRedirects: 1 },
    ),
  ).resolves.toEqual({ text: "ok", failure: null });
  expect(fixture.requests[0]).toMatchObject({
    hostname: "8.8.8.8",
    servername: "example.org",
    headers: { host: "example.org" },
    agent: false,
  });
});

it("does not connect when DNS resolves after the deadline", async () =>
{
  vi.useFakeTimers();
  let complete: (value: FixtureAddress[]) => void = () =>
  {};
  fixture.dns = new Promise((resolve) =>
  {
    complete = resolve;
  });
  const result = readPublicPage(
    "http://example.org/",
    { timeoutMs: 50, maxBytes: 100, maxRedirects: 1 },
  );
  await vi.advanceTimersByTimeAsync(51);
  await expect(result).resolves.toEqual({ text: null, failure: "TIMEOUT" });
  complete([{ address: "8.8.8.8", family: 4 }]);
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.requests).toHaveLength(0);
  vi.useRealTimers();
});

it("destroys a stalled response when the deadline expires", async () =>
{
  vi.useFakeTimers();
  fixture.responses.push({
    status: 200,
    headers: { "content-type": "text/plain" },
    body: Buffer.from(""),
    stalled: true,
  });
  const result = readPublicPage(
    "http://example.org/",
    { timeoutMs: 50, maxBytes: 100, maxRedirects: 1 },
  );
  await vi.advanceTimersByTimeAsync(51);
  await expect(result).resolves.toEqual({ text: null, failure: "TIMEOUT" });
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.destroyed).toBe(true);
  vi.useRealTimers();
});
