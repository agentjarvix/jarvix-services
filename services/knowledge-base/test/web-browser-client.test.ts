import { mcpRequestListener } from "@agentjarvix/sdk/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { BrowserNotAvailableError, pageFromBrowser } from "../src/infrastructure/web/browser-page-fetch.ts";
import { FetchRefusedError } from "../src/infrastructure/web/public-fetcher.ts";
import {
  type BrowserLane,
  BrowserRefusedError,
  largestAnswerBytes,
  WebBrowserClient,
} from "../src/infrastructure/web/web-browser-client.ts";

/** What the made-up Web Browser answers to the next calls, in order; the last answer repeats. */
interface Answer
{
  readonly text: string;
  readonly isError?: boolean;
}

const opened = (html: string, httpStatus = 200): Answer => ({
  text: JSON.stringify({
    finalAddress: "https://example.test/page",
    httpStatus,
    contentType: "text/html",
    html,
  }),
});
const refused = (code: string): Answer => ({ text: JSON.stringify({ code, message: code }), isError: true });

interface AskedCall
{
  readonly lane: string;
  readonly authorization: string | undefined;
  readonly tenant: string;
  readonly seconds: number | undefined;
}

const answers: Answer[] = [];
const asked: AskedCall[] = [];
let server: Server;
let url: URL;
let token = "token-1";

const InputSchema = z.object({ address: z.string(), lane: z.string(), seconds: z.number().optional() });

beforeAll(async () =>
{
  server = createServer((request, response) =>
  {
    const { authorization, ...headers } = request.headers;
    const tenant = ["platform", "tenant", "agent"].map((name) => String(headers[`x-jarvix-${name}`])).join(
      "/",
    );
    const handler = createMcpHandler(() =>
    {
      const mcp = new McpServer({ name: "web-browser", version: "0" });
      mcp.registerTool("open_page", {
        description: "Open a page",
        inputSchema: InputSchema,
      }, (input) =>
      {
        asked.push({ lane: input.lane, authorization, tenant, seconds: input.seconds });
        const answer = answers.length > 1 ? answers.shift() : answers[0];
        if (answer === undefined) throw new Error("No answer was set");
        return {
          content: [{ type: "text", text: answer.text }],
          ...(answer.isError === true ? { isError: true } : {}),
        };
      });
      return mcp;
    }, { maxRequestBodySize: 64 * 1024 });
    response.on("close", () => void handler.close());
    mcpRequestListener(handler, { maxRequestBodySize: 64 * 1024 })(request, response).catch(() =>
    {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}/mcp`);
});

afterAll(async () =>
{
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const scope = { platformId: "app", tenantId: "clínica 1" };

function clientOf(): WebBrowserClient
{
  return new WebBrowserClient(url, { accessToken: () => Promise.resolve(token) });
}

async function failureOf(call: Promise<unknown>): Promise<string>
{
  try
  {
    await call;
  }
  catch (error)
  {
    if (error instanceof BrowserRefusedError) return error.failure;
    throw error;
  }
  return "none";
}

function ask(client: WebBrowserClient, lane: BrowserLane): Promise<unknown>
{
  return client.openPage(scope, "https://example.test/page", lane);
}

describe("The Web Browser client", () =>
{
  it("opens a page with the access it was given, asked for on each request, and gives what the browser answered", async () =>
  {
    answers.splice(0, answers.length, opened("<html><body>Opening hours</body></html>"));
    asked.length = 0;
    const client = clientOf();
    const page = await client.openPage(scope, "https://example.test/page", "SITE", 5);
    expect(page).toEqual({
      finalAddress: "https://example.test/page",
      httpStatus: 200,
      contentType: "text/html",
      html: "<html><body>Opening hours</body></html>",
    });
    token = "token-2";
    await client.openPage(scope, "https://example.test/page", "SITE");
    expect(asked.map((call) => call.authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(asked[0]).toMatchObject({ lane: "SITE", seconds: 5 });
    await client.close();
  });

  it("says for which tenant each page is, also when several are asked for at once on one connection", async () =>
  {
    answers.splice(0, answers.length, opened("<html></html>"));
    asked.length = 0;
    const client = clientOf();
    const other = { platformId: "app", tenantId: "b", agentId: "agente 2" };
    await Promise.all(
      [scope, other, scope].map((of) => client.openPage(of, "https://example.test/page", "SITE")),
    );
    expect(asked.map((call) => call.tenant).toSorted()).toEqual([
      "app/b/agente%202",
      "app/cl%C3%ADnica%201/undefined",
      "app/cl%C3%ADnica%201/undefined",
    ]);
    await client.close();
  });

  it("asks only once when no place came, in either lane: the browser already waited for one", async () =>
  {
    const client = clientOf();
    for (const lane of ["CONVERSATION", "SITE"] as const)
    {
      answers.splice(0, answers.length, refused("BUSY"), opened("<html></html>"));
      asked.length = 0;
      expect(await failureOf(ask(client, lane))).toBe("BUSY");
      expect(asked).toHaveLength(1);
    }
    await client.close();
  });

  it("says the reason the browser gave, and when it could not be reached or answered something else", async () =>
  {
    const client = clientOf();
    for (const code of ["TOO_LARGE", "NOT_PUBLIC", "TIMEOUT", "NOT_A_PAGE", "CANNOT_OPEN"])
    {
      answers.splice(0, answers.length, refused(code));
      expect(await failureOf(ask(client, "SITE"))).toBe(code);
    }
    answers.splice(0, answers.length, { text: "not json" });
    expect(await failureOf(ask(client, "SITE"))).toBe("UNAVAILABLE");
    answers.splice(0, answers.length, { text: JSON.stringify({ html: "<p>" }) });
    expect(await failureOf(ask(client, "SITE"))).toBe("UNAVAILABLE");
    answers.splice(0, answers.length, opened("a".repeat(largestAnswerBytes + 1)));
    expect(await failureOf(ask(client, "SITE"))).toBe("TOO_LARGE");
    await client.close();
    const nobody = new WebBrowserClient(new URL("http://127.0.0.1:9/mcp"), {
      accessToken: () => Promise.resolve("t"),
    });
    expect(await failureOf(ask(nobody, "SITE"))).toBe("UNAVAILABLE");
  });
});

describe("The page of the Web Browser as a fetched page", () =>
{
  it("gives the page as UTF-8 HTML, and refuses as a fetch does: a 404 of the site is a page that is gone", async () =>
  {
    const page = await pageFromBrowser(
      () =>
        Promise.resolve({
          finalAddress: "https://example.test/final",
          httpStatus: 200,
          contentType: "text/html",
          html: "<p>Ação</p>",
        }),
      "https://example.test/start",
    );
    expect(page).toMatchObject({ status: "OK", finalUrl: "https://example.test/final" });
    if (page.status !== "OK") throw new Error("The page was not given");
    expect(page.contentType).toBe("text/html; charset=utf-8");
    expect(page.body.toString("utf8")).toBe("<p>Ação</p>");
    const gone = pageFromBrowser(
      () =>
        Promise.resolve({
          finalAddress: "https://example.test/x",
          httpStatus: 404,
          contentType: "text/html",
          html: "",
        }),
      "https://example.test/x",
    );
    await expect(gone).rejects.toMatchObject({ failure: "HTTP_STATUS", httpStatus: 404 });
    const busy = pageFromBrowser(
      () => Promise.reject(new BrowserRefusedError("BUSY", "busy")),
      "https://example.test/x",
    );
    await expect(busy).rejects.toBeInstanceOf(BrowserNotAvailableError);
    const timedOut = pageFromBrowser(
      () => Promise.reject(new BrowserRefusedError("TIMEOUT", "slow")),
      "https://example.test/x",
    );
    await expect(timedOut).rejects.toBeInstanceOf(FetchRefusedError);
    await expect(timedOut).rejects.toMatchObject({ failure: "TIMEOUT" });
  });
});
