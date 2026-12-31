import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { CamelCasePlugin, Kysely, PostgresDialect, sql } from "kysely";
import { createServer, type Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { createCitiesDoor } from "../src/infrastructure/mcp/cities-door.ts";
import {
  type CitiesMcpDependencies,
  createModelCitiesMcpServer,
  createPlatformCitiesMcpServer,
} from "../src/infrastructure/mcp/cities-mcp-server.ts";
import { PostgreSqlCityBatches } from "../src/infrastructure/postgresql/catalog/postgresql-city-batches.ts";
import { PostgreSqlRegions } from "../src/infrastructure/postgresql/catalog/postgresql-regions.ts";
import type { DB } from "../src/infrastructure/postgresql/generated/database.ts";

/**
 * The real cities service: its door with the real access check against a local JWKS, its tools over a real PostGIS
 * catalog, and a real MCP client that sends the JSON the providers service's client sends.
 */

interface InsertedRegion
{
  readonly id: string;
}

interface StoredBoundary
{
  readonly wkb: Uint8Array;
  readonly digest: string;
}

const issuer = "https://access.example/realms/jarvix";
const audience = "cities";
const runtimeClient = "jarvix-runtime";
const providersClient = "providers";
const keyId = "test-key";
const release = "2026-11-18.0";

let environment: DatabaseEnvironment | undefined;
let owner: Kysely<DB> | undefined;
let runtime: Kysely<DB> | undefined;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwksServer: Server;
let door: Server;
let doorUrl: string;

function ownerDatabase(): Kysely<DB>
{
  if (owner === undefined) throw new Error("PostgreSQL fixture is unavailable");
  return owner;
}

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

async function insertBoundary(divisionId: string, polygon: string, parentId: string): Promise<string>
{
  const { rows: [row] } = await sql<InsertedRegion>`WITH boundary AS (
      SELECT public.ST_AsBinary(public.ST_GeomFromText(${polygon}, 4326)) AS wkb
    )
    INSERT INTO region (kind, name, parent_id, overture, overture_boundary_wkb)
    SELECT 'CITY', ${divisionId}, ${parentId}::uuid, jsonb_build_object('divisionId', ${divisionId}::text,
      'release', ${release}::text, 'sourceName', ${divisionId}::text, 'aliases', '[]'::jsonb,
      'boundaryDigest', encode(sha256(wkb), 'hex')), wkb FROM boundary RETURNING id`.execute(ownerDatabase());
  if (row === undefined) throw new Error("Expected a Region fixture");
  return row.id;
}

/** One tool call exactly as the providers client makes it: a new client, the headers and the arguments. */
async function call(
  headers: Record<string, string>,
  tool: string,
  arguments_: Record<string, unknown>,
): Promise<unknown>
{
  const client = new Client({ name: "jarvix-providers", version: "0.1.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${doorUrl}/mcp/platform`), { requestInit: { headers } }),
  );
  try
  {
    const result = await client.callTool({ name: tool, arguments: arguments_ });
    expect(result.isError).not.toBe(true);
    return result.structuredContent;
  }
  finally
  {
    await client.close();
  }
}

const RevisionSchema = z.strictObject({
  divisionId: z.string(),
  release: z.string(),
  boundaryDigest: z.string(),
});
const BoundariesSchema = z.strictObject({
  boundaries: z.array(z.strictObject({
    regionId: z.string(),
    revision: RevisionSchema,
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    wkb: z.base64(),
  })),
});

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities_owner") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  runtime = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("cities") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  keys = await generateKeyPair("RS256");
  const jwk: JWK = { ...await exportJWK(keys.publicKey), kid: keyId, alg: "RS256", use: "sig" };
  jwksServer = createServer((_request, response) =>
  {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
  });
  const jwksUrl = await listen(jwksServer);
  const tools: CitiesMcpDependencies = {
    batches: new PostgreSqlCityBatches(runtime),
    regions: new PostgreSqlRegions(runtime),
    log: () =>
    {},
  };
  door = createCitiesDoor(
    {
      access: { issuer, audience, jwksUri: `${jwksUrl}/jwks` },
      trustedPlatforms: new Set([runtimeClient]),
    },
    {
      servers: {
        "/mcp": () => createModelCitiesMcpServer(tools),
        "/mcp/platform": () => createPlatformCitiesMcpServer(tools),
      },
      log: () =>
      {},
    },
  );
  doorUrl = await listen(door);
});

afterAll(async () =>
{
  await Promise.all([close(door), close(jwksServer), owner?.destroy(), runtime?.destroy()]);
});

it("answers the providers client's calls, directly and through the Runtime, from the real catalog", async () =>
{
  const database = ownerDatabase();
  const brazil = await database.insertInto("region").values({
    kind: "COUNTRY",
    name: "Brazil",
    countryCode: "BR",
  })
    .returning("id").executeTakeFirstOrThrow();
  const state = await database.insertInto("region").values({
    kind: "STATE",
    name: "State",
    parentId: brazil.id,
  })
    .returning("id").executeTakeFirstOrThrow();
  const city = await insertBoundary("city", "POLYGON((10 30,20 30,20 40,10 40,10 30))", state.id);
  const neighbor = await insertBoundary("neighbor", "POLYGON((20 30,30 30,30 40,20 40,20 30))", state.id);
  const unknown = "01900000-0000-7000-8000-000000000000";
  const { rows: [stored] } = await sql<StoredBoundary>`SELECT overture_boundary_wkb AS wkb,
      overture->>'boundaryDigest' AS digest FROM region WHERE id = ${city}::uuid`.execute(database);
  if (stored === undefined) throw new Error("Expected the stored boundary");
  const direct = {
    authorization: `Bearer ${await access(providersClient)}`,
    "x-jarvix-platform": encodeURIComponent(providersClient),
    "x-jarvix-tenant": encodeURIComponent("loader-customer"),
    "x-jarvix-agent": encodeURIComponent("loader"),
  };
  const throughRuntime = {
    authorization: `Bearer ${await access(runtimeClient)}`,
    "x-jarvix-platform": encodeURIComponent(providersClient),
    "x-jarvix-tenant": encodeURIComponent("loader-customer"),
    "x-jarvix-agent": encodeURIComponent("loader"),
    "x-jarvix-run": "CONVERSATION",
  };

  for (const headers of [direct, throughRuntime])
  {
    const regions = await call(headers, "read_regions", { ids: [city, unknown] });
    expect(regions).toEqual({
      regions: [{
        id: city,
        name: "city",
        kind: "CITY",
        municipalityCode: null,
        countryCode: "BR",
        deleted: false,
        boundaryDigest: stored.digest,
      }],
    });

    const { boundaries } = BoundariesSchema.parse(
      await call(headers, "read_boundaries", { regionIds: [city, neighbor, unknown] }),
    );
    expect(boundaries.map((boundary) => boundary.regionId).sort()).toEqual([city, neighbor].sort());
    const boundary = boundaries.find((item) => item.regionId === city);
    if (boundary === undefined) throw new Error("Expected the city's boundary");
    expect(boundary.bbox).toEqual([10, 30, 20, 40]);
    expect(Buffer.from(boundary.wkb, "base64").equals(Buffer.from(stored.wkb))).toBe(true);

    const classified = await call(headers, "classify_points", {
      requests: [
        { regionId: city, revision: boundary.revision, points: [[11, 31], [25, 35], [5, 30]] },
        { regionId: city, revision: { ...boundary.revision, release: "2026-11-18.1" }, points: [[11, 31]] },
      ],
    });
    expect(classified).toEqual({
      classifications: [
        { regionId: city, inside: [true, false, false] },
        { regionId: city, inside: null },
      ],
    });
  }
});

it("refuses a direct call that names another platform, and a call without a tenant", async () =>
{
  const refused = async (headers: Record<string, string>): Promise<number> =>
    (await fetch(`${doorUrl}/mcp/platform`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })).status;
  const authorization = `Bearer ${await access(providersClient)}`;
  expect(
    await refused({
      authorization,
      "x-jarvix-platform": "another-platform",
      "x-jarvix-tenant": "loader-customer",
      "x-jarvix-agent": "loader",
    }),
  )
    .toBe(403);
  expect(await refused({ authorization, "x-jarvix-platform": providersClient })).toBe(400);
  expect(
    await refused({
      "x-jarvix-platform": providersClient,
      "x-jarvix-tenant": "loader-customer",
      "x-jarvix-agent": "loader",
    }),
  ).toBe(401);
});
