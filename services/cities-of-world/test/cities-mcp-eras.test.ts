import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCitiesDoor } from "../src/infrastructure/mcp/cities-door.ts";
import {
  type CitiesMcpDependencies,
  createModelCitiesMcpServer,
  createPlatformCitiesMcpServer,
} from "../src/infrastructure/mcp/cities-mcp-server.ts";

const issuer = "https://access.example/realms/jarvix";
const audience = "cities";
const keyId = "test-key";
const city = "01900000-0000-7000-8000-000000000001";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwksServer: Server;
let door: Server;
let modelUrl: URL;
let platformUrl: URL;

function listen(server: Server): Promise<URL>
{
  return new Promise((resolve) =>
  {
    server.listen(0, "127.0.0.1", () =>
    {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("The server has no port");
      resolve(new URL(`http://127.0.0.1:${String(address.port)}`));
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

const tools: CitiesMcpDependencies = {
  batches: {
    readRegions: () =>
      Promise.resolve([{
        id: city,
        name: "City",
        kind: "CITY",
        municipalityCode: null,
        countryCode: "BR",
        deleted: false,
        boundaryDigest: "a".repeat(64),
      }]),
    readBoundaries: () => Promise.resolve([]),
    classifyPoints: () => Promise.resolve([]),
  },
  regions: {
    searchCities: () => Promise.resolve([]),
    isCountryKnown: () => Promise.resolve(true),
    readNeighboringCities: () => Promise.resolve([]),
  },
  log: () => undefined,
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
      access: { issuer, audience, jwksUri: `${jwksUrl.href}jwks` },
      trustedPlatforms: new Set(),
    },
    {
      servers: {
        "/mcp": () => createModelCitiesMcpServer(tools),
        "/mcp/platform": () => createPlatformCitiesMcpServer(tools),
      },
      log: () => undefined,
    },
  );
  const doorUrl = await listen(door);
  modelUrl = new URL("/mcp", doorUrl);
  platformUrl = new URL("/mcp/platform", doorUrl);
});

afterAll(async () =>
{
  await Promise.all([close(door), close(jwksServer)]);
});

function access(): Promise<string>
{
  return new SignJWT({ client_id: "app-one" })
    .setProtectedHeader({ alg: "RS256", kid: keyId })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}

/** A client of one era, with the access and headers of its caller when it is authenticated. */
async function connectOf(era: "modern" | "legacy", url: URL, authenticated = true): Promise<Client>
{
  const client = new Client(
    { name: "test", version: "0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  const headers = authenticated
    ? {
      authorization: `Bearer ${await access()}`,
      "x-jarvix-platform": "app-one",
      "x-jarvix-tenant": "customer-1",
      "x-jarvix-agent": "agent-1",
    }
    : {};
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  expect(client.getProtocolEra()).toBe(era);
  return client;
}

describe.each(["modern", "legacy"] as const)(
  "the cities service, for a %s client at the same addresses",
  (era) =>
  {
    it("offers the model exactly find_city at /mcp and the platforms exactly the batch reads at /mcp/platform, each input closed to what it does not name", async () =>
    {
      const model = await connectOf(era, modelUrl);
      const application = await connectOf(era, platformUrl);
      try
      {
        const modelTools = (await model.listTools()).tools;
        const platformTools = (await application.listTools()).tools;
        expect(modelTools.map((item) => item.name)).toEqual(["find_city"]);
        expect(platformTools.map((item) => item.name).sort()).toEqual([
          "classify_points",
          "read_boundaries",
          "read_neighboring_cities",
          "read_regions",
        ]);
        for (const item of [...modelTools, ...platformTools])
        {
          expect(item.inputSchema).toMatchObject({ additionalProperties: false });
        }
      }
      finally
      {
        await Promise.all([model.close(), application.close()]);
      }
    });

    it("refuses on each path the tools of the other", async () =>
    {
      const model = await connectOf(era, modelUrl);
      const application = await connectOf(era, platformUrl);
      try
      {
        await expect(model.callTool({ name: "read_regions", arguments: { ids: [city] } })).rejects
          .toMatchObject({ code: -32602 });
        await expect(application.callTool({ name: "find_city", arguments: { city: "City" } })).rejects
          .toMatchObject({ code: -32602 });
      }
      finally
      {
        await Promise.all([model.close(), application.close()]);
      }
    });

    it("answers a call with the same result, and keeps the text of an error", async () =>
    {
      const client = await connectOf(era, platformUrl);
      try
      {
        const read = await client.callTool({ name: "read_regions", arguments: { ids: [city] } });
        expect(read.structuredContent).toMatchObject({ regions: [{ id: city, name: "City" }] });
        const refused = await client.callTool({ name: "read_regions", arguments: { ids: ["not-an-id"] } });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).not.toBe("[]");
      }
      finally
      {
        await client.close();
      }
    });

    it("refuses an unknown tool as invalid params", async () =>
    {
      const client = await connectOf(era, platformUrl);
      try
      {
        await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toMatchObject({
          code: -32602,
        });
      }
      finally
      {
        await client.close();
      }
    });

    it("refuses a call without access with 401", async () =>
    {
      await expect(connectOf(era, modelUrl, false)).rejects.toMatchObject({ status: 401 });
      await expect(connectOf(era, platformUrl, false)).rejects.toMatchObject({ status: 401 });
    });
  },
);
