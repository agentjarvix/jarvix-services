import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CitiesMcpClient } from "../src/infrastructure/mcp/cities-mcp-client.ts";
import { createClientCredentialsToken } from "../src/infrastructure/mcp/client-credentials-token.ts";

const regionId = "0199d000-0000-7000-8000-000000000011";
const digest = "a".repeat(64);
const revision = { divisionId: "d1", release: "2026-11-19.0", boundaryDigest: digest };

interface Seen
{
  readonly authorization: string | undefined;
  readonly application: string | undefined;
  readonly tenant: string | undefined;
  readonly tool: string;
}

const seen: Seen[] = [];
let server: Server;
let url: URL;

const ReadRegionsInput = z.strictObject({ ids: z.array(z.string()) });
const ReadBoundariesInput = z.strictObject({ regionIds: z.array(z.string()) });
const ClassifyPointsInput = z.strictObject({ requests: z.array(z.looseObject({ regionId: z.string() })) });

interface SeenHeaders
{
  readonly authorization?: string;
  readonly application?: string;
  readonly tenant?: string;
}

function tools(headers: SeenHeaders): McpServer
{
  const mcp = new McpServer({ name: "cities", version: "0" });
  const record = (tool: string): void =>
  {
    seen.push({
      authorization: headers.authorization,
      application: headers.application,
      tenant: headers.tenant,
      tool,
    });
  };
  mcp.registerTool("read_regions", { inputSchema: ReadRegionsInput }, ({ ids }) =>
  {
    record("read_regions");
    const regions = ids.map((id) => ({
      id,
      name: "Foz",
      kind: "CITY",
      municipalityCode: null,
      countryCode: "BR",
      deleted: false,
      boundaryDigest: digest,
    }));
    return { content: [{ type: "text", text: "regions" }], structuredContent: { regions } };
  });
  mcp.registerTool(
    "read_boundaries",
    { inputSchema: ReadBoundariesInput },
    (input) =>
    {
      record("read_boundaries");
      const boundaries = input.regionIds.map((id) => ({
        regionId: id,
        revision,
        bbox: [-54.7, -25.6, -54.4, -25.4],
        wkb: Buffer.from([1, 2, 3, 255]).toString("base64"),
      }));
      return { content: [{ type: "text", text: "boundaries" }], structuredContent: { boundaries } };
    },
  );
  mcp.registerTool(
    "classify_points",
    { inputSchema: ClassifyPointsInput },
    ({ requests }) =>
    {
      record("classify_points");
      const classifications = requests.map(({ regionId: id }) => ({ regionId: id, inside: [true, false] }));
      return { content: [{ type: "text", text: "classified" }], structuredContent: { classifications } };
    },
  );
  return mcp;
}

beforeAll(async () =>
{
  server = createServer((request, response) =>
  {
    const mcp = tools({
      ...(request.headers.authorization === undefined
        ? {}
        : { authorization: request.headers.authorization }),
      ...(typeof request.headers["x-envoy-application"] === "string"
        ? { application: request.headers["x-envoy-application"] }
        : {}),
      ...(typeof request.headers["x-envoy-tenant"] === "string"
        ? { tenant: request.headers["x-envoy-tenant"] }
        : {}),
    });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    response.on("close", () =>
    {
      void transport.close();
      void mcp.close();
    });
    void mcp.connect(transport).then(() => transport.handleRequest(request, response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}/mcp`);
});

afterAll(async () =>
{
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("asks cities in one call for each batch, naming its application and tenant and sending its access", async () =>
{
  const cities = new CitiesMcpClient(url, {
    applicationId: "providers app",
    tenantId: "tenant/1",
    accessToken: () => Promise.resolve("the-access"),
  });
  const regions = await cities.readRegions([regionId]);
  expect(regions).toEqual([{
    id: regionId,
    name: "Foz",
    kind: "CITY",
    municipalityCode: null,
    countryCode: "BR",
    deleted: false,
    boundaryDigest: digest,
  }]);
  const boundaries = await cities.readBoundaries([regionId]);
  expect([...(boundaries[0]?.wkb ?? [])]).toEqual([1, 2, 3, 255]);
  expect(boundaries[0]?.revision).toEqual(revision);
  const point = [-54.5, -25.5] as const;
  const classified = await cities.classifyPoints([{ regionId, revision, points: [point, point] }]);
  expect(classified).toEqual([{ regionId, inside: [true, false] }]);
  expect(seen.map((entry) => entry.tool)).toEqual(["read_regions", "read_boundaries", "classify_points"]);
  for (const entry of seen)
  {
    expect(entry.authorization).toBe("Bearer the-access");
    expect(decodeURIComponent(entry.application ?? "")).toBe("providers app");
    expect(decodeURIComponent(entry.tenant ?? "")).toBe("tenant/1");
  }
});

it("makes no call for an empty batch", async () =>
{
  seen.length = 0;
  const cities = new CitiesMcpClient(url, {
    applicationId: "a",
    tenantId: "t",
    accessToken: () => Promise.resolve("x"),
  });
  expect(await cities.readRegions([])).toEqual([]);
  expect(await cities.readBoundaries([])).toEqual([]);
  expect(await cities.classifyPoints([])).toEqual([]);
  expect(seen).toEqual([]);
});

it("keeps an access until shortly before it expires and never echoes the credentials in a refusal", async () =>
{
  let clock = 0;
  let asked = 0;
  const tokenServer = createServer((_request, response) =>
  {
    asked += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ access_token: `token-${String(asked)}`, expires_in: 300 }));
  });
  await new Promise<void>((resolve) => tokenServer.listen(0, "127.0.0.1", resolve));
  const address = tokenServer.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  const token = createClientCredentialsToken(
    {
      tokenUrl: new URL(`http://127.0.0.1:${String(address.port)}/token`),
      clientId: "id",
      clientSecret: "secret",
    },
    () => clock,
  );
  expect(await token()).toBe("token-1");
  clock = 200_000;
  expect(await token()).toBe("token-1");
  clock = 275_000;
  expect(await token()).toBe("token-2");
  await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
  const refused = createServer((_request, response) => response.writeHead(401).end("secret"));
  await new Promise<void>((resolve) => refused.listen(0, "127.0.0.1", resolve));
  const refusedAddress = refused.address();
  if (refusedAddress === null || typeof refusedAddress === "string")
  {
    throw new Error("The server has no port");
  }
  const failing = createClientCredentialsToken({
    tokenUrl: new URL(`http://127.0.0.1:${String(refusedAddress.port)}/token`),
    clientId: "id",
    clientSecret: "secret",
  });
  await expect(failing()).rejects.toThrow(/401/u);
  await expect(failing()).rejects.not.toThrow(/secret/u);
  await new Promise<void>((resolve) => refused.close(() => resolve()));
});
