import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCitiesDoor } from "../src/infrastructure/mcp/cities-door.ts";
import { createCitiesMcpServer } from "../src/infrastructure/mcp/cities-mcp-server.ts";

const issuer = "https://access.example/realms/jarvix";
const audience = "cities";
const keyId = "test-key";
const city = "01900000-0000-7000-8000-000000000001";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwksServer: Server;
let door: Server;
let doorUrl: URL;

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
      trustedApplications: new Set(),
    },
    {
      server: () =>
        createCitiesMcpServer({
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
            readNeighboringCities: () => Promise.resolve([]),
          },
          log: () => undefined,
        }),
      log: () => undefined,
    },
  );
  doorUrl = new URL("/mcp", await listen(door));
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
async function connectOf(era: "modern" | "legacy", authenticated = true): Promise<Client>
{
  const client = new Client(
    { name: "test", version: "0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  const headers = authenticated
    ? { authorization: `Bearer ${await access()}`, "x-jarvix-tenant": "tenant-1" }
    : {};
  await client.connect(new StreamableHTTPClientTransport(doorUrl, { requestInit: { headers } }));
  expect(client.getProtocolEra()).toBe(era);
  return client;
}

describe.each(["modern", "legacy"] as const)(
  "the cities service, for a %s client at the same address",
  (era) =>
  {
    it("lists the same tools, each input closed to what it does not name", async () =>
    {
      const client = await connectOf(era);
      try
      {
        const { tools } = await client.listTools();
        expect(tools.map((item) => item.name).sort()).toEqual([
          "classify_points",
          "find_city",
          "read_boundaries",
          "read_neighboring_cities",
          "read_regions",
        ]);
        for (const item of tools) expect(item.inputSchema).toMatchObject({ additionalProperties: false });
      }
      finally
      {
        await client.close();
      }
    });

    it("answers a call with the same result, and keeps the text of an error", async () =>
    {
      const client = await connectOf(era);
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
      const client = await connectOf(era);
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
      await expect(connectOf(era, false)).rejects.toMatchObject({ status: 401 });
    });
  },
);
