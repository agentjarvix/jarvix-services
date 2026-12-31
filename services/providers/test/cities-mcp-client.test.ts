import { mcpRequestListener } from "@agentjarvix/sdk/mcp";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CitiesMcpClient } from "../src/infrastructure/mcp/cities-mcp-client.ts";
import { createClientCredentialsToken } from "../src/infrastructure/mcp/client-credentials-token.ts";

const regionId = "0199d000-0000-7000-8000-000000000011";
const digest = "a".repeat(64);
const neighborRegionId = "0199d000-0000-7000-8000-000000000022";
const staleRegionId = "0199d000-0000-7000-8000-0000000000ee";
const calls: string[] = [];
const revision = { divisionId: "d1", release: "2026-11-19.0", boundaryDigest: digest };

interface Seen
{
  readonly authorization: string | undefined;
  readonly platform: string | undefined;
  readonly tenant: string | undefined;
  readonly agent: string | undefined;
  readonly tool: string;
}

const seen: Seen[] = [];
let server: Server;
let url: URL;

const uuid = z.uuidv7();
const ReadRegionsInput = z.strictObject({ ids: z.array(uuid).max(500) });
const ReadBoundariesInput = z.strictObject({ regionIds: z.array(uuid).max(50) });
const Revision = z.strictObject({
  divisionId: z.string().min(1),
  release: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/u),
  boundaryDigest: z.string().regex(/^[0-9a-f]{64}$/u),
});
const ReadNeighborsInput = z.strictObject({ cityRegionId: uuid });
const ClassifyPointsInput = z.strictObject({
  requests: z.array(z.strictObject({
    regionId: uuid,
    revision: Revision,
    points: z.array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)])).max(500),
  })).max(50),
});

interface SeenHeaders
{
  readonly authorization?: string;
  readonly platform?: string;
  readonly tenant?: string;
  readonly agent?: string;
}

function tools(headers: SeenHeaders): McpServer
{
  const mcp = new McpServer({ name: "cities", version: "0" });
  const record = (tool: string): void =>
  {
    calls.push(tool);
    seen.push({
      authorization: headers.authorization,
      platform: headers.platform,
      tenant: headers.tenant,
      agent: headers.agent,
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
  mcp.registerTool("read_neighboring_cities", { inputSchema: ReadNeighborsInput }, ({ cityRegionId }) =>
  {
    record("read_neighboring_cities");
    const cities = cityRegionId === regionId ? [{ id: neighborRegionId, name: "Santa Terezinha" }] : [];
    return { content: [{ type: "text", text: "neighbors" }], structuredContent: { cities } };
  });
  mcp.registerTool(
    "classify_points",
    { inputSchema: ClassifyPointsInput },
    ({ requests }) =>
    {
      record("classify_points");
      const classifications = requests.map(({ regionId: id, points }) => ({
        regionId: id,
        inside: id === staleRegionId ? null : points.map(([longitude]) => longitude > 0),
      }));
      return { content: [{ type: "text", text: "classified" }], structuredContent: { classifications } };
    },
  );
  return mcp;
}

beforeAll(async () =>
{
  server = createServer((request, response) =>
  {
    const handler = createMcpHandler(() =>
      tools({
        ...(request.headers.authorization === undefined
          ? {}
          : { authorization: request.headers.authorization }),
        ...(typeof request.headers["x-jarvix-platform"] === "string"
          ? { platform: request.headers["x-jarvix-platform"] }
          : {}),
        ...(typeof request.headers["x-jarvix-tenant"] === "string"
          ? { tenant: request.headers["x-jarvix-tenant"] }
          : {}),
        ...(typeof request.headers["x-jarvix-agent"] === "string"
          ? { agent: request.headers["x-jarvix-agent"] }
          : {}),
      })
    );
    response.on("close", () => void handler.close());
    void mcpRequestListener(handler)(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}/mcp/platform`);
});

afterAll(async () =>
{
  await new Promise<void>((resolve) =>
  {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

it("asks cities in one call for each batch, naming its platform and agent and sending its access", async () =>
{
  const cities = new CitiesMcpClient(url, {
    platformId: "providers app",
    tenantId: "customer/1",
    agentId: "agent/1",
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
  expect(classified).toEqual([{ regionId, inside: [false, false] }]);
  expect(seen.map((entry) => entry.tool)).toEqual(["read_regions", "read_boundaries", "classify_points"]);
  for (const entry of seen)
  {
    expect(entry.authorization).toBe("Bearer the-access");
    expect(decodeURIComponent(entry.platform ?? "")).toBe("providers app");
    expect(decodeURIComponent(entry.tenant ?? "")).toBe("customer/1");
    expect(decodeURIComponent(entry.agent ?? "")).toBe("agent/1");
  }
});

it("makes no call for an empty batch", async () =>
{
  seen.length = 0;
  const cities = new CitiesMcpClient(url, {
    platformId: "a",
    tenantId: "c",
    agentId: "t",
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
      timeoutMs: 1000,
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
    timeoutMs: 1000,
  });
  await expect(failing()).rejects.toThrow(/401/u);
  await expect(failing()).rejects.not.toThrow(/secret/u);
  await new Promise<void>((resolve) => refused.close(() => resolve()));
});

function ids(count: number, offset = 0): string[]
{
  return Array.from(
    { length: count },
    (_, index) => `0199d000-0000-7000-8000-${String(offset + index).padStart(12, "0")}`,
  );
}

function client(): CitiesMcpClient
{
  return new CitiesMcpClient(url, {
    platformId: "a",
    tenantId: "c",
    agentId: "t",
    accessToken: () => Promise.resolve("x"),
  });
}

it("splits a batch at the limits of the cities tools and joins the answers", async () =>
{
  calls.length = 0;
  const cities = client();
  expect(await cities.readRegions(ids(501))).toHaveLength(501);
  expect(calls).toEqual(["read_regions", "read_regions"]);
  calls.length = 0;
  expect(await cities.readBoundaries(ids(120))).toHaveLength(120);
  expect(calls).toEqual(["read_boundaries", "read_boundaries", "read_boundaries"]);
  await cities.close();
});

it("splits points and requests at the limits, in point order, and a revision no longer current is null", async () =>
{
  calls.length = 0;
  const cities = client();
  const points = Array.from(
    { length: 1200 },
    (_, index): readonly [number, number] => [index % 2 === 0 ? 1 : -1, 0],
  );
  const [first, second] = await cities.classifyPoints([
    { regionId, revision, points },
    { regionId: staleRegionId, revision, points: [[1, 0]] },
  ]);
  expect(first?.inside).toHaveLength(1200);
  expect(first?.inside?.slice(0, 4)).toEqual([true, false, true, false]);
  expect(second).toEqual({ regionId: staleRegionId, inside: null });
  expect(calls).toEqual(["classify_points"]);
  calls.length = 0;
  const many = ids(120).map((id) => ({ regionId: id, revision, points: [[1, 0]] as const }));
  expect(await cities.classifyPoints(many)).toHaveLength(120);
  expect(calls).toEqual(["classify_points", "classify_points", "classify_points"]);
  await cities.close();
});

it("keeps one connection and sends the renewed access on each request", async () =>
{
  seen.length = 0;
  let issued = 0;
  const cities = new CitiesMcpClient(url, {
    platformId: "a",
    tenantId: "c",
    agentId: "t",
    accessToken: () =>
    {
      issued += 1;
      return Promise.resolve(`access-${String(issued)}`);
    },
  });
  await cities.readRegions([regionId]);
  await cities.readRegions([regionId]);
  const tokens = seen.map((entry) => entry.authorization);
  expect(new Set(tokens).size).toBe(tokens.length);
  expect(tokens.at(-1)).toBe(`Bearer access-${String(issued)}`);
  await cities.close();
});

it("shares one request between callers that find the access expired together, and times out", async () =>
{
  let asked = 0;
  const slow = createServer((_request, response) =>
  {
    asked += 1;
    setTimeout(() =>
    {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ access_token: "shared", expires_in: 300 }));
    }, 50);
  });
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const address = slow.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  const tokenUrl = new URL(`http://127.0.0.1:${String(address.port)}/token`);
  const token = createClientCredentialsToken({
    tokenUrl,
    clientId: "id",
    clientSecret: "s",
    timeoutMs: 1000,
  });
  expect(await Promise.all([token(), token(), token()])).toEqual(["shared", "shared", "shared"]);
  expect(asked).toBe(1);
  const hurried = createClientCredentialsToken({ tokenUrl, clientId: "id", clientSecret: "s", timeoutMs: 5 });
  await expect(hurried()).rejects.toThrow();
  await new Promise<void>((resolve) => slow.close(() => resolve()));
});

it("asks cities for the neighbors of one city, and gets none for a city without them", async () =>
{
  calls.length = 0;
  const cities = new CitiesMcpClient(url, {
    platformId: "providers app",
    tenantId: "customer/1",
    agentId: "agent/1",
    accessToken: () => Promise.resolve("the-access"),
  });
  expect(await cities.readNeighboringCities(regionId)).toEqual([{
    id: neighborRegionId,
    name: "Santa Terezinha",
  }]);
  expect(await cities.readNeighboringCities(staleRegionId)).toEqual([]);
  expect(calls).toEqual(["read_neighboring_cities", "read_neighboring_cities"]);
});
