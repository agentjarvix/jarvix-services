import { mcpRequestListener } from "@agentjarvix/sdk/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { WebBrowserPageDrawer } from "../src/infrastructure/mcp/web-browser-page-drawer.ts";

interface Answer
{
  readonly text: string;
  readonly isError?: boolean;
}
interface AskedPage
{
  readonly address: string;
  readonly lane: string;
  readonly seconds: number | undefined;
  readonly format: string | undefined;
  readonly authorization: string | undefined;
  readonly caller: string;
}

const InputSchema = z.object({
  address: z.string(),
  lane: z.string(),
  seconds: z.number().optional(),
  format: z.string().optional(),
});
const pageAddress = "https://lima.example/";
const asked: AskedPage[] = [];
let requests = 0;
/** What the made-up Web Browser answers; it never answers while this is null. */
let answer: Answer | null = null;
let server: Server;
let url: URL;

function opened(text: string, httpStatus = 200): Answer
{
  return {
    text: JSON.stringify({ finalAddress: pageAddress, httpStatus, contentType: "text/html", text }),
  };
}

beforeAll(async () =>
{
  server = createServer((request, response) =>
  {
    requests += 1;
    const { authorization, ...headers } = request.headers;
    const caller = ["platform", "tenant", "agent"].map((name) => String(headers[`x-jarvix-${name}`])).join(
      "/",
    );
    const handler = createMcpHandler(() =>
    {
      const mcp = new McpServer({ name: "web-browser", version: "0" });
      mcp.registerTool("open_page", { description: "Open a page", inputSchema: InputSchema }, async (input) =>
      {
        asked.push({
          address: input.address,
          lane: input.lane,
          seconds: input.seconds,
          format: input.format,
          authorization,
          caller,
        });
        if (answer === null) await new Promise((resolve) => response.once("close", resolve));
        return {
          content: [{ type: "text", text: answer?.text ?? "" }],
          ...(answer?.isError === true ? { isError: true } : {}),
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

beforeEach(() =>
{
  asked.length = 0;
  requests = 0;
});

afterAll(async () =>
{
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const caller = { platformId: "app", tenantId: "clínica 1", agentId: "agente 1" };

it("asks for the page as one of a conversation, for the tenant of each search, and gives its words", async () =>
{
  answer = opened("Lima Open today");
  const drawer = new WebBrowserPageDrawer(url, () => Promise.resolve("token"));
  const pages = await Promise.all([
    drawer.draw(pageAddress, caller, 5900),
    drawer.draw(pageAddress, { platformId: "app", tenantId: "2", agentId: "agente 1" }, 8000),
  ]);
  expect(pages).toEqual([
    { status: "DRAWN", text: "Lima Open today" },
    { status: "DRAWN", text: "Lima Open today" },
  ]);
  const page = { address: pageAddress, lane: "CONVERSATION", format: "TEXT", authorization: "Bearer token" };
  expect(asked.toSorted((one, other) => Number(one.seconds) - Number(other.seconds))).toEqual([
    { ...page, seconds: 5, caller: "app/cl%C3%ADnica%201/agente%201" },
    { ...page, seconds: 8, caller: "app/2/agente%201" },
  ]);
  await drawer.close();
});

it.each([
  ["BUSY", "BUSY"],
  ["TIMEOUT", "TIMEOUT"],
  ["NOT_PUBLIC", "REFUSED"],
  ["CANNOT_OPEN", "REFUSED"],
])("says %s of the service as %s", async (code, status) =>
{
  answer = { text: JSON.stringify({ code, message: code }), isError: true };
  const drawer = new WebBrowserPageDrawer(url, () => Promise.resolve("token"));
  expect(await drawer.draw(pageAddress, caller, 5000)).toEqual({ status });
  await drawer.close();
});

it("does not take the page of an error or of a block of the site for the page", async () =>
{
  answer = opened("Access denied", 403);
  const drawer = new WebBrowserPageDrawer(url, () => Promise.resolve("token"));
  expect(await drawer.draw(pageAddress, caller, 5000)).toEqual({ status: "REFUSED" });
  await drawer.close();
});

it("answers in its time when the service does not, also while it still asks for the access", async () =>
{
  answer = null;
  const drawer = new WebBrowserPageDrawer(url, () => Promise.resolve("token"));
  expect(await drawer.draw(pageAddress, caller, 300)).toEqual({ status: "TIMEOUT" });
  const waiting = new WebBrowserPageDrawer(url, () =>
    new Promise(() =>
    {}));
  expect(await waiting.draw(pageAddress, caller, 100)).toEqual({ status: "TIMEOUT" });
  await drawer.close();
});

it("keeps the connection when a page takes too long", async () =>
{
  answer = opened("Ready");
  const drawer = new WebBrowserPageDrawer(url, () => Promise.resolve("token"));
  expect(await drawer.draw(pageAddress, caller, 5000)).toEqual({ status: "DRAWN", text: "Ready" });
  const connecting = requests - asked.length;
  expect(connecting).toBeGreaterThan(0);
  answer = null;
  expect(await drawer.draw(pageAddress, caller, 200)).toEqual({ status: "TIMEOUT" });
  expect(await drawer.draw(pageAddress, caller, 200)).toEqual({ status: "TIMEOUT" });
  answer = opened("Ready");
  expect(await drawer.draw(pageAddress, caller, 5000)).toEqual({ status: "DRAWN", text: "Ready" });
  expect(asked).toHaveLength(4);
  expect(requests - asked.length).toBe(connecting);
  await drawer.close();
});

it("says that the browser is down when it is not reached or gives no access, and asks again at the next page", async () =>
{
  answer = opened("Back");
  const nowhere = new WebBrowserPageDrawer(
    new URL("http://127.0.0.1:1/mcp"),
    () => Promise.resolve("token"),
  );
  expect(await nowhere.draw(pageAddress, caller, 5000)).toEqual({ status: "DOWN" });
  let isRefused = true;
  const drawer = new WebBrowserPageDrawer(
    url,
    () => isRefused ? Promise.reject(new Error("no access")) : Promise.resolve("token"),
  );
  expect(await drawer.draw(pageAddress, caller, 5000)).toEqual({ status: "DOWN" });
  isRefused = false;
  expect(await drawer.draw(pageAddress, caller, 5000)).toEqual({ status: "DRAWN", text: "Back" });
  await drawer.close();
});
