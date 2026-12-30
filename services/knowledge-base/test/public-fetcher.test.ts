import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPublicAddress } from "../src/domain/services/public-address.ts";
import {
  type AddressResolver,
  type ConditionalRequest,
  fetcherUserAgent,
  type FetchFailure,
  fetchPublic,
  FetchRefusedError,
  type PublicFetchDependencies,
  type PublicFetchLimits,
} from "../src/infrastructure/web/public-fetcher.ts";
import { fetchUpload, isFromUploadHost } from "../src/infrastructure/web/upload-fetch.ts";

const limits: PublicFetchLimits = { maxBytes: 1000, timeoutMs: 2000, maxRedirects: 3 };

interface SeenRequest
{
  readonly url: string;
  readonly host: string | undefined;
  readonly ifNoneMatch: string | undefined;
  readonly userAgent: string | undefined;
}

let server: Server;
let port: string;
const seen: SeenRequest[] = [];

beforeAll(async () =>
{
  server = createServer((request: IncomingMessage, response: ServerResponse) =>
  {
    const url = request.url ?? "/";
    seen.push({
      url,
      host: request.headers.host,
      ifNoneMatch: request.headers["if-none-match"],
      userAgent: request.headers["user-agent"],
    });
    if (url === "/page")
    {
      response.writeHead(200, {
        "content-type": "text/html",
        etag: "\"v1\"",
        "last-modified": "Mon, 01 Jan 2029 00:00:00 GMT",
      });
      response.end("<h1>Horário</h1>");
    }
    else if (url === "/same" && request.headers["if-none-match"] === "\"v1\"")
    {
      response.writeHead(304);
      response.end();
    }
    else if (url === "/big")
    {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("x".repeat(5000));
    }
    else if (url === "/hang")
    {
      // Never answers.
    }
    else if (url === "/to-page")
    {
      response.writeHead(302, { location: "/page" });
      response.end();
    }
    else if (url === "/to-other-host")
    {
      response.writeHead(302, { location: `http://other.test:${port}/same` });
      response.end();
    }
    else if (url === "/same-host-hop")
    {
      response.writeHead(302, { location: "/same" });
      response.end();
    }
    else if (url === "/to-metadata")
    {
      response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      response.end();
    }
    else if (url === "/to-private-name")
    {
      response.writeHead(301, { location: "http://internal.test/admin" });
      response.end();
    }
    else if (url === "/to-ftp")
    {
      response.writeHead(302, { location: "ftp://example.test/x" });
      response.end();
    }
    else if (url === "/loop")
    {
      response.writeHead(302, { location: "/loop" });
      response.end();
    }
    else
    {
      response.writeHead(404);
      response.end("no");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("The server has no port");
  port = String(bound.port);
});

afterAll(async () =>
{
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Names that a hostile customer might give, and what each resolves to; a literal address resolves to itself. */
const zone: Readonly<Record<string, readonly string[]>> = {
  "site.test": ["127.0.0.1"],
  "other.test": ["127.0.0.1"],
  "files.test": ["127.0.0.1"],
  "internal.test": ["10.1.2.3"],
  "loopback.test": ["127.0.0.1"],
  "mixed.test": ["93.184.216.34", "192.168.0.10"],
  "mapped.test": ["::ffff:127.0.0.1"],
};

const resolve: AddressResolver = (hostname) =>
{
  const answers = zone[hostname] ?? [hostname];
  return Promise.resolve(answers.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
};

/** The real rule: nothing private is reached. */
const strict: PublicFetchDependencies = {
  resolve,
  isPublic: isPublicAddress,
  allowedPorts: new Set(["", "80", "443"]),
};

/** A stand-in for a public site: only the local test server's address passes, and its port is allowed. */
function standIn(): PublicFetchDependencies
{
  return { resolve, isPublic: (address) => address === "127.0.0.1", allowedPorts: new Set(["", port]) };
}

async function refusal(
  address: string,
  dependencies: PublicFetchDependencies,
  conditional: ConditionalRequest = {},
): Promise<FetchFailure>
{
  try
  {
    await fetchPublic(address, limits, conditional, dependencies);
  }
  catch (cause)
  {
    if (cause instanceof FetchRefusedError) return cause.failure;
    throw cause;
  }
  throw new Error("The fetch was not refused");
}

describe("what is refused before any connection", () =>
{
  it.each(
    [
      ["ftp://example.test/x", "SCHEME"],
      ["file:///etc/passwd", "SCHEME"],
      ["javascript:alert(1)", "SCHEME"],
      ["not an address", "SCHEME"],
      ["https://user:secret@example.test/", "CREDENTIALS"],
      ["http://example.test:8080/", "PORT"],
      ["http://example.test:22/", "PORT"],
    ] as const,
  )("refuses %s as %s", async (address, failure) =>
  {
    expect(await refusal(address, strict)).toBe(failure);
  });

  it.each([
    "http://127.0.0.1/",
    "http://localhost/",
    "http://loopback.test/",
    "http://internal.test/",
    "http://10.0.0.5/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://192.168.1.1/",
    "http://172.16.0.1/",
    "http://[::1]/",
    "http://[fe80::1]/",
    "http://[fd00::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://mapped.test/",
    "http://mixed.test/",
    "http://2130706433/",
    "http://0x7f.0.0.1/",
  ])("refuses %s because an address it has is not public", async (address) =>
  {
    expect(["ADDRESS", "DNS"]).toContain(await refusal(address, strict));
  });

  it("judges every address a name has: one private answer refuses the name", async () =>
  {
    expect(await refusal("http://mixed.test/", strict)).toBe("ADDRESS");
  });

  it("refuses a name that does not resolve", async () =>
  {
    const unresolved: PublicFetchDependencies = {
      ...strict,
      resolve: () => Promise.reject(new Error("ENOTFOUND")),
    };
    expect(await refusal("http://nowhere.test/", unresolved)).toBe("DNS");
  });
});

describe("what is read from a public site", () =>
{
  it("reads a page and keeps its validators, and connects to the address that was judged while naming the site in Host", async () =>
  {
    seen.length = 0;
    const result = await fetchPublic(`http://site.test:${port}/page`, limits, {}, standIn());
    expect(result).toMatchObject({ status: "OK", contentType: "text/html", etag: "\"v1\"" });
    if (result.status === "OK") expect(result.body.toString()).toBe("<h1>Horário</h1>");
    expect(seen[0]?.host).toBe(`site.test:${port}`);
    expect(seen[0]?.userAgent).toBe(fetcherUserAgent);
    expect(fetcherUserAgent).toMatch(/^JarvixKnowledgeBase\/\d.* \(\+https:\/\/\S+\)$/u);
  });

  it("sends the validators it holds and gets NOT_MODIFIED", async () =>
  {
    seen.length = 0;
    const result = await fetchPublic(`http://site.test:${port}/same`, limits, { etag: "\"v1\"" }, standIn());
    expect(result.status).toBe("NOT_MODIFIED");
    expect(seen[0]?.ifNoneMatch).toBe("\"v1\"");
  });

  it("sends the validators only to the host that was asked: a redirect to another host is not told what the first one served", async () =>
  {
    seen.length = 0;
    // /same answers 304 only to a request that holds the validator, so a 404 here means none was sent.
    expect(await refusal(`http://site.test:${port}/to-other-host`, standIn(), { etag: "\"v1\"" })).toBe(
      "HTTP_STATUS",
    );
    expect(seen.map((request) => [request.host, request.ifNoneMatch])).toEqual([
      [`site.test:${port}`, "\"v1\""],
      [`other.test:${port}`, undefined],
    ]);
    seen.length = 0;
    const same = await fetchPublic(
      `http://site.test:${port}/same-host-hop`,
      limits,
      { etag: "\"v1\"" },
      standIn(),
    );
    expect(same.status).toBe("NOT_MODIFIED");
  });

  it("follows a redirect to another public place", async () =>
  {
    const result = await fetchPublic(`http://site.test:${port}/to-page`, limits, {}, standIn());
    expect(result.status).toBe("OK");
    expect(result.finalUrl).toBe(`http://site.test:${port}/page`);
  });

  it("refuses a redirect to the metadata address, to a name that is internal, and to another scheme", async () =>
  {
    expect(await refusal(`http://site.test:${port}/to-metadata`, standIn())).toBe("ADDRESS");
    expect(await refusal(`http://site.test:${port}/to-private-name`, standIn())).toBe("ADDRESS");
    expect(await refusal(`http://site.test:${port}/to-ftp`, standIn())).toBe("SCHEME");
  });

  it("downloads a file the person sent only from the one host, once, with no redirect, and cut off past its size", async () =>
  {
    const host = "files.test";
    expect(isFromUploadHost(`https://${host}/a`, host)).toBe(true);
    expect(isFromUploadHost(`https://evil.${host}/a`, host)).toBe(false);
    expect(isFromUploadHost(`https://${host}.evil.test/a`, host)).toBe(false);
    expect(isFromUploadHost(`https://${host}/a`, null)).toBe(false);
    const ok = await fetchUpload(`http://${host}:${port}/page`, host, limits, standIn());
    expect(ok.status).toBe("OK");
    // Another host: refused before anything is asked of it.
    const before = seen.length;
    await expect(fetchUpload(`http://site.test:${port}/page`, host, limits, standIn())).rejects.toMatchObject(
      {
        failure: "ADDRESS",
      },
    );
    expect(seen.length).toBe(before);
    // A redirect is not followed, even to the same host.
    await expect(fetchUpload(`http://${host}:${port}/to-page`, host, limits, standIn())).rejects
      .toMatchObject({
        failure: "REDIRECTS",
      });
    await expect(fetchUpload(`http://${host}:${port}/big`, host, limits, standIn())).rejects.toMatchObject({
      failure: "TOO_LARGE",
    });
  });

  it("stops a redirect loop, a body that is too large, a slow site and a status that is not good", async () =>
  {
    expect(await refusal(`http://site.test:${port}/loop`, standIn())).toBe("REDIRECTS");
    expect(await refusal(`http://site.test:${port}/big`, standIn())).toBe("TOO_LARGE");
    expect(await refusal(`http://site.test:${port}/missing`, standIn())).toBe("HTTP_STATUS");
    await expect(fetchPublic(`http://site.test:${port}/missing`, limits, {}, standIn())).rejects
      .toMatchObject({
        httpStatus: 404,
      });
    const quick: PublicFetchLimits = { ...limits, timeoutMs: 300 };
    await expect(fetchPublic(`http://site.test:${port}/hang`, quick, {}, standIn())).rejects.toMatchObject({
      failure: "TIMEOUT",
    });
  });
});
