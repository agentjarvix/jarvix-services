import { AccessKeysUnavailable, AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { PageLogLine } from "../src/application/open-page.ts";
import type { ReadLogLine } from "../src/application/read-page.ts";
import type { PageReadResult, ReadLimits } from "../src/domain/page-reading.ts";
import {
  type IPageRenderer,
  type PageLimits,
  PageRefusedError,
  type RenderedPage,
} from "../src/domain/page-renderer.ts";
import { webBrowserHttpServer } from "../src/infrastructure/mcp/web-browser-mcp-server.ts";
import { MemoryBrowserLine, podOf } from "./memory-browser-line.ts";

/** A renderer that gives what the test sets, and waits while the test holds it. */
class FakeRenderer implements IPageRenderer
{
  public html = "<html><body>Opening hours</body></html>";
  public refuse: PageRefusedError | null = null;
  public hold: Promise<void> = Promise.resolve();
  public readonly limits: PageLimits[] = [];

  public async render(address: string, limits: PageLimits): Promise<RenderedPage>
  {
    this.limits.push(limits);
    await this.hold;
    if (this.refuse !== null) throw this.refuse;
    return { finalAddress: address, httpStatus: 200, contentType: "text/html", html: this.html };
  }

  public close(): Promise<void>
  {
    return Promise.resolve();
  }
}

const PageSchema = z.strictObject({
  finalAddress: z.string(),
  httpStatus: z.int(),
  contentType: z.string(),
  html: z.string(),
});

const renderer = new FakeRenderer();
const lines: PageLogLine[] = [];
const line = new MemoryBrowserLine();
interface ReadCall
{
  readonly address: string;
  readonly limits: ReadLimits;
}
const readCalls: ReadCall[] = [];
const readLines: ReadLogLine[] = [];
let readResult: PageReadResult = { text: "Hours 8 to 18", failure: null };
let server: Server;
let url: URL;

const verify: AccessVerifier = (access) =>
{
  if (access === "access-of-knowledge-base") return Promise.resolve("knowledge-base");
  if (access === "access-of-an-agent") return Promise.resolve("some-agent");
  if (access === "keys-down") return Promise.reject(new AccessKeysUnavailable("jwks"));
  return Promise.reject(new AccessRefused("signature"));
};

beforeAll(async () =>
{
  server = webBrowserHttpServer({
    verify,
    trustedClients: new Set(["knowledge-base"]),
    pages: {
      places: podOf(line),
      renderer,
      settings: { conversationMs: 8000, siteMs: 20000, maxBytes: 5 * 1024 * 1024 },
      log: (logged) => lines.push(logged),
      now: () => Date.now(),
    },
    reading: {
      read: (address, limits) =>
      {
        readCalls.push({ address, limits });
        return Promise.resolve(readResult);
      },
      log: (logged) => readLines.push(logged),
      now: () => Date.now(),
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}`);
});

afterAll(async () =>
{
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const ofTenant = { "x-jarvix-platform": "app", "x-jarvix-tenant": "tenant%20a" };

async function connect(headers: Readonly<Record<string, string>> = ofTenant): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: "Bearer access-of-knowledge-base", ...headers } },
    }),
  );
  return client;
}

function post(path: string, headers: Record<string, string>): Promise<Response>
{
  return fetch(new URL(path, url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

describe("The door of the Web Browser", () =>
{
  it("refuses a call with no access, a refused access, keys that are down and a client that is not trusted", async () =>
  {
    expect((await post("/mcp", {})).status).toBe(401);
    expect((await post("/mcp", { authorization: "Bearer forged" })).status).toBe(401);
    expect((await post("/mcp", { authorization: "Bearer keys-down" })).status).toBe(503);
    // A valid access of a client that is not trusted: no agent gets in, whatever its signature.
    expect((await post("/mcp", { authorization: "Bearer access-of-an-agent" })).status).toBe(403);
    expect((await post("/other", { authorization: "Bearer access-of-knowledge-base" })).status).toBe(404);
  });

  it("offers a tool that opens a page and one that reads it, and gives the page as one text block of JSON with no copy", async () =>
  {
    const client = await connect();
    try
    {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["open_page", "read"]);
      const result = await client.callTool({
        name: "open_page",
        arguments: { address: "https://example.test/horarios", lane: "SITE" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content).toHaveLength(1);
      const [block] = Array.isArray(result.content) ? result.content : [];
      expect(JSON.parse(block?.type === "text" ? block.text : "")).toEqual({
        finalAddress: "https://example.test/horarios",
        httpStatus: 200,
        contentType: "text/html",
        html: "<html><body>Opening hours</body></html>",
      });
      expect(renderer.limits.at(-1)).toEqual({ timeoutMs: 20000, maxBytes: 5 * 1024 * 1024 });
      expect(lines.at(-1)).toMatchObject({ caller: "knowledge-base", lane: "SITE", outcome: "OPENED" });
    }
    finally
    {
      await client.close();
    }
  });

  it("reads a page with no browser and no place in the line, and says in a code why it could not", async () =>
  {
    const opened = renderer.limits.length;
    const asked = line.requests.length;
    const address = "https://example.test/horarios";
    const client = await connect();
    try
    {
      const read = await client.callTool({ name: "read", arguments: { address } });
      expect(read.isError).not.toBe(true);
      expect(read.content).toEqual([{ type: "text", text: "{\"text\":\"Hours 8 to 18\"}" }]);
      readResult = { text: null, failure: "BLOCKED" };
      const refused = await client.callTool({ name: "read", arguments: { address } });
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([{ type: "text", text: "{\"code\":\"BLOCKED\"}" }]);
    }
    finally
    {
      await client.close();
    }
    expect(readCalls).toEqual(
      Array(2).fill({ address, limits: { timeoutMs: 20_000, maxBytes: 1_048_576, maxRedirects: 3 } }),
    );
    expect(readLines.map(({ caller, outcome }) => [caller, outcome])).toEqual([
      ["knowledge-base", "READ"],
      ["knowledge-base", "BLOCKED"],
    ]);
    expect([renderer.limits.length, line.requests.length]).toEqual([opened, asked]);
  });

  it("gives only the words of a page when the caller asks for text", async () =>
  {
    renderer.html = "<html><head><title>City</title></head><body><h1>Hours</h1><p>8 to 18</p></body></html>";
    const client = await connect();
    const result = await client.callTool({
      name: "open_page",
      arguments: { address: "https://example.test/horarios", lane: "CONVERSATION", format: "TEXT" },
    });
    await client.close();
    const [block] = Array.isArray(result.content) ? result.content : [];
    expect(JSON.parse(block?.type === "text" ? block.text : "")).toEqual({
      finalAddress: "https://example.test/horarios",
      httpStatus: 200,
      contentType: "text/html",
      text: "Hours 8 to 18",
    });
  });

  it("counts a page for the platform, the tenant and the agent that the caller names, and for the whole tenant when it names no agent", async () =>
  {
    const arguments_ = { address: "https://example.test/horarios", lane: "SITE" };
    for (const headers of [ofTenant, { ...ofTenant, "x-jarvix-agent": "agent%201" }])
    {
      const client = await connect(headers);
      await client.callTool({ name: "open_page", arguments: arguments_ });
      await client.close();
    }
    const counted = line.requests.slice(-2).map(({ request }) => [
      request.platformId,
      request.tenantId,
      request.agentId,
    ]);
    expect(counted).toEqual([
      ["app", "tenant a", null],
      ["app", "tenant a", "agent 1"],
    ]);
  });

  it.each([
    ["a call that names nobody", {}],
    ["a call that names no customer", { "x-jarvix-platform": "app" }],
    ["a call that names no platform", { "x-jarvix-tenant": "tenant-a", "x-jarvix-agent": "agent-1" }],
    ["a header that cannot be read", { ...ofTenant, "x-jarvix-tenant": "%E0%A4%A" }],
    ["the headers before the platform model, which name no customer", {
      "x-jarvix-application": "app",
      "x-jarvix-tenant": "agent-1",
    }],
    ["a run that does not say of which agent it is", {
      "x-jarvix-platform": "app",
      "x-jarvix-tenant": "tenant-a",
      "x-jarvix-run": "CONVERSATION",
    }],
  ])("refuses %s", async (_what, headers) =>
  {
    const refusedCall = await post("/mcp", { authorization: "Bearer access-of-knowledge-base", ...headers });
    expect(refusedCall.status).toBe(400);
  });

  it("carries a page of several MB whole", async () =>
  {
    renderer.html = `<html><body>${"a".repeat(4 * 1024 * 1024)}</body></html>`;
    const client = await connect();
    try
    {
      const result = await client.callTool({
        name: "open_page",
        arguments: { address: "https://example.test/large", lane: "SITE" },
      });
      const [block] = Array.isArray(result.content) ? result.content : [];
      const page = PageSchema.parse(JSON.parse(block?.type === "text" ? block.text : "{}"));
      expect(page.html.length).toBe(renderer.html.length);
    }
    finally
    {
      renderer.html = "<html><body>Opening hours</body></html>";
      await client.close();
    }
  });

  it("answers BUSY for a lane with no place in its time, and TOO_LARGE or NOT_PUBLIC as errors with a code", async () =>
  {
    const client = await connect();
    let open: () => void = () => undefined;
    renderer.hold = new Promise<void>((resolve) =>
    {
      open = resolve;
    });
    try
    {
      const first = client.callTool({
        name: "open_page",
        arguments: { address: "https://example.test/a", lane: "SITE" },
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const second = await connect();
      try
      {
        const busy = await second.callTool({
          name: "open_page",
          arguments: { address: "https://example.test/b", lane: "SITE", seconds: 1 },
        });
        expect(busy.isError).toBe(true);
        expect(JSON.stringify(busy.content)).toContain("BUSY");
        const asked = performance.now();
        const atOnce = await second.callTool({
          name: "open_page",
          arguments: { address: "https://example.test/b", lane: "SITE", waitSeconds: 0 },
        });
        expect(JSON.stringify(atOnce.content)).toContain("BUSY");
        // Its lane would have it wait much longer.
        expect(performance.now() - asked).toBeLessThan(900);
      }
      finally
      {
        await second.close();
      }
      open();
      expect((await first).isError).not.toBe(true);
    }
    finally
    {
      renderer.hold = Promise.resolve();
      await client.close();
    }
    renderer.refuse = new PageRefusedError("TOO_LARGE", "The page is too large to be read");
    const again = await connect();
    try
    {
      const large = await again.callTool({
        name: "open_page",
        arguments: { address: "https://example.test/c", lane: "CONVERSATION" },
      });
      expect(large.isError).toBe(true);
      expect(JSON.stringify(large.content)).toContain("TOO_LARGE");
      renderer.refuse = null;
      const internal = await again.callTool({
        name: "open_page",
        arguments: { address: "http://10.0.0.5/", lane: "CONVERSATION" },
      });
      expect(internal.isError).toBe(true);
      expect(JSON.stringify(internal.content)).toContain("NOT_PUBLIC");
    }
    finally
    {
      renderer.refuse = null;
      await again.close();
    }
  });
});
