import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type CitiesDoorEntry,
  type CitiesToolServer,
  createCitiesDoor,
} from "../src/infrastructure/mcp/cities-door.ts";

const issuer = "https://access.example/realms/jarvix";
const audience = "cities";
const WhoamiOutputSchema = z.object({ caller: z.json() });
const runtimeClient = "jarvix-runtime";
const keyId = "test-key";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwksServer: Server;
let door: Server;
let doorUrl: string;
const entries: CitiesDoorEntry[] = [];

function listen(server: Server): Promise<string>
{
  return new Promise((resolve) =>
  {
    server.listen(0, "127.0.0.1", () =>
    {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("The server has no port");
      resolve(`http://127.0.0.1:${String(address.port)}`);
    });
  });
}

function close(server: Server): Promise<void>
{
  return new Promise((resolve) =>
  {
    server.close(() => resolve());
  });
}

function access(clientId: string): Promise<string>
{
  return new SignJWT({ client_id: clientId })
    .setProtectedHeader({ alg: "RS256", kid: keyId })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}

/** What the `whoami` tool of the test server answers: who the door says is calling. */
async function whoami(path: string, headers: Record<string, string>): Promise<unknown>
{
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${doorUrl}${path}`), { requestInit: { headers } }),
  );
  try
  {
    return (await client.callTool({ name: "whoami" })).structuredContent;
  }
  finally
  {
    await client.close();
  }
}

async function status(path: string, headers: Record<string, string>): Promise<number>
{
  return (await fetch(`${doorUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).status;
}

/** Who the door says is calling, the same on both paths. */
const whoamiServer: CitiesToolServer = (caller) =>
{
  const server = new McpServer({ name: "cities", version: "0.1.0" });
  server.registerTool("whoami", { outputSchema: WhoamiOutputSchema }, () => ({
    content: [{ type: "text", text: "caller" }],
    structuredContent: { caller },
  }));
  return server;
};

beforeAll(async () =>
{
  keys = await generateKeyPair("RS256");
  const jwk: JWK = { ...await exportJWK(keys.publicKey), kid: keyId, alg: "RS256", use: "sig" };
  jwksServer = createServer((_request, response) =>
  {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
  });
  const jwksUrl = await listen(jwksServer);
  door = createCitiesDoor(
    {
      access: { issuer, audience, jwksUri: `${jwksUrl}/jwks` },
      trustedPlatforms: new Set([runtimeClient]),
    },
    {
      servers: { "/mcp": whoamiServer, "/mcp/platform": whoamiServer },
      log: (entry) => entries.push(entry),
    },
  );
  doorUrl = await listen(door);
});

afterAll(async () =>
{
  await Promise.all([close(door), close(jwksServer)]);
});

describe.each(["/mcp", "/mcp/platform"])("the door of the cities service at %s", (path) =>
{
  it("gives the same caller to a direct call and to a call through the Runtime", async () =>
  {
    const direct = await whoami(path, {
      authorization: `Bearer ${await access("app-one")}`,
      "x-jarvix-platform": "app-one",
      "x-jarvix-tenant": "customer-1",
      "x-jarvix-agent": "agent-1",
      "x-jarvix-person": encodeURIComponent("pessoa João"),
    });
    const throughRuntime = await whoami(path, {
      authorization: `Bearer ${await access(runtimeClient)}`,
      "x-jarvix-platform": "app-one",
      "x-jarvix-tenant": "customer-1",
      "x-jarvix-agent": "agent-1",
      "x-jarvix-person": encodeURIComponent("pessoa João"),
      "x-jarvix-run": "CAPTURE",
    });
    expect(direct).toEqual({
      caller: { platformId: "app-one", tenantId: "customer-1", agentId: "agent-1", personId: "pessoa João" },
    });
    expect(throughRuntime).toEqual({
      caller: {
        platformId: "app-one",
        tenantId: "customer-1",
        agentId: "agent-1",
        personId: "pessoa João",
        run: "CAPTURE",
      },
    });
    expect(entries.at(-1)).toEqual({ status: 200, run: "CAPTURE" });
  });

  it("still serves a call of the earlier kind: the application header is the platform and the tenant header is the agent", async () =>
  {
    const earlier = await whoami(path, {
      authorization: `Bearer ${await access("app-one")}`,
      "x-jarvix-tenant": "agent-1",
    });
    expect(earlier).toEqual({ caller: { platformId: "app-one", agentId: "agent-1" } });
  });

  it("refuses a direct call that names another platform", async () =>
  {
    expect(
      await status(path, {
        authorization: `Bearer ${await access("app-one")}`,
        "x-jarvix-platform": "app-two",
        "x-jarvix-tenant": "customer-1",
        "x-jarvix-agent": "agent-1",
      }),
    ).toBe(403);
  });

  it("refuses a header that is missing, blank, too long or not percent-encoded", async () =>
  {
    const authorization = `Bearer ${await access("app-one")}`;
    expect(await status(path, { authorization })).toBe(400);
    const named = { authorization, "x-jarvix-platform": "app-one", "x-jarvix-tenant": "customer-1" };
    expect(await status(path, { ...named, "x-jarvix-agent": "" })).toBe(400);
    expect(await status(path, { ...named, "x-jarvix-agent": "t".repeat(201) })).toBe(400);
    expect(await status(path, { ...named, "x-jarvix-agent": "%E0%A4%A" })).toBe(400);
    expect(await status(path, { ...named, "x-jarvix-agent": "%20%20" })).toBe(400);
    // A call of the new kind needs all three: the agent is never read as its customer, nor the customer as its agent.
    expect(await status(path, { authorization, "x-jarvix-platform": "app-one", "x-jarvix-agent": "agent-1" }))
      .toBe(400);
    expect(
      await status(path, { authorization, "x-jarvix-tenant": "customer-1", "x-jarvix-agent": "agent-1" }),
    ).toBe(400);
  });

  it("refuses a call whose access is missing or not valid, before reading any header", async () =>
  {
    expect(await status(path, { "x-jarvix-tenant": "agent-1" })).toBe(401);
    expect(await status(path, { authorization: "Bearer not-an-access", "x-jarvix-tenant": "agent-1" })).toBe(
      401,
    );
  });
});

it("answers only at the two paths, exactly", async () =>
{
  for (const path of ["/other", "/", "/mcp/", "/mcp/platform/", "/mcp/platform/more", "/mcp/other"])
  {
    expect((await fetch(`${doorUrl}${path}`)).status).toBe(404);
  }
});
