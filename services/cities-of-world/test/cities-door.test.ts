import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type CitiesDoorEntry, createCitiesDoor } from "../src/infrastructure/mcp/cities-door.ts";

const issuer = "https://access.example/realms/jarvix";
const audience = "cities";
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
async function whoami(headers: Record<string, string>): Promise<unknown>
{
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${doorUrl}/mcp`), { requestInit: { headers } }),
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

async function status(headers: Record<string, string>): Promise<number>
{
  return (await fetch(`${doorUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).status;
}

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
      trustedApplications: new Set([runtimeClient]),
    },
    {
      server: (caller) =>
      {
        const server = new McpServer({ name: "cities", version: "0.1.0" });
        server.registerTool("whoami", { outputSchema: { caller: z.json() } }, () => ({
          content: [{ type: "text", text: "caller" }],
          structuredContent: { caller },
        }));
        return server;
      },
      log: (entry) => entries.push(entry),
    },
  );
  doorUrl = await listen(door);
});

afterAll(async () =>
{
  await Promise.all([close(door), close(jwksServer)]);
});

describe("the door of the cities service", () =>
{
  it("gives the same caller to a direct call and to a call through the Runtime", async () =>
  {
    const direct = await whoami({
      authorization: `Bearer ${await access("app-one")}`,
      "x-jarvix-tenant": "tenant-1",
      "x-jarvix-person": encodeURIComponent("pessoa João"),
    });
    const throughRuntime = await whoami({
      authorization: `Bearer ${await access(runtimeClient)}`,
      "x-jarvix-application": "app-one",
      "x-jarvix-tenant": "tenant-1",
      "x-jarvix-person": encodeURIComponent("pessoa João"),
      "x-jarvix-run": "CAPTURE",
    });
    expect(direct).toEqual({
      caller: { applicationId: "app-one", tenantId: "tenant-1", personId: "pessoa João" },
    });
    expect(throughRuntime).toEqual({
      caller: { applicationId: "app-one", tenantId: "tenant-1", personId: "pessoa João", run: "CAPTURE" },
    });
    expect(entries.at(-1)).toEqual({ status: 200, run: "CAPTURE" });
  });

  it("refuses a direct call that names another application", async () =>
  {
    expect(
      await status({
        authorization: `Bearer ${await access("app-one")}`,
        "x-jarvix-application": "app-two",
        "x-jarvix-tenant": "tenant-1",
      }),
    ).toBe(403);
  });

  it("refuses a header that is missing, blank, too long or not percent-encoded", async () =>
  {
    const authorization = `Bearer ${await access("app-one")}`;
    expect(await status({ authorization })).toBe(400);
    expect(await status({ authorization, "x-jarvix-tenant": "" })).toBe(400);
    expect(await status({ authorization, "x-jarvix-tenant": "t".repeat(201) })).toBe(400);
    expect(await status({ authorization, "x-jarvix-tenant": "%E0%A4%A" })).toBe(400);
    expect(await status({ authorization, "x-jarvix-tenant": "%20%20" })).toBe(400);
  });

  it("refuses a call whose access is missing or not valid, before reading any header", async () =>
  {
    expect(await status({ "x-jarvix-tenant": "tenant-1" })).toBe(401);
    expect(await status({ authorization: "Bearer not-an-access", "x-jarvix-tenant": "tenant-1" })).toBe(401);
  });

  it("answers only at /mcp", async () =>
  {
    expect((await fetch(`${doorUrl}/other`)).status).toBe(404);
  });
});
