import { AccessKeysUnavailable, AccessRefused, type AccessVerifier } from "@jarvix/sdk/access";
import { afterAll, beforeAll, expect, it } from "vitest";
import { remindersMcpHttpServer } from "../src/infrastructure/mcp/reminders-mcp-server.ts";
import { InMemoryReminders } from "./support/in-memory-reminders.ts";

/** Accesses made for this run, each naming the application it was issued to, so none is written in the code. */
const applicationOf = new Map<string, string>([["access-of-app-a", "app-a"], ["access-of-envoy", "envoy"]]);

const verify: AccessVerifier = (access) =>
{
  if (access === "keys-down") return Promise.reject(new AccessKeysUnavailable(new Error("down")));
  const applicationId = applicationOf.get(access);
  return applicationId === undefined
    ? Promise.reject(new AccessRefused("signature"))
    : Promise.resolve(applicationId);
};

let url: string;
let close: () => Promise<void>;

beforeAll(async () =>
{
  const server = remindersMcpHttpServer({
    verify,
    trustedClients: new Set(["envoy"]),
    log: () => undefined,
    reminders: new InMemoryReminders(),
    now: () => new Date(),
    timeZone: "America/Sao_Paulo",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = `http://127.0.0.1:${String(address.port)}/mcp`;
  close = () => new Promise((resolve) => server.close(() => resolve()));
});

afterAll(async () =>
{
  await close();
});

const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
});

async function call(headers: Record<string, string>): Promise<number>
{
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: initialize,
  });
  await response.arrayBuffer();
  return response.status;
}

it("answers a direct call that names its own tenant and, through Envoy, one that names another application", async () =>
{
  expect(await call({ authorization: "Bearer access-of-app-a", "x-envoy-tenant": "t-1" })).toBe(200);
  expect(
    await call({
      authorization: "Bearer access-of-app-a",
      "x-envoy-application": "app-a",
      "x-envoy-tenant": "t-1",
    }),
  )
    .toBe(200);
  expect(
    await call({
      authorization: "Bearer access-of-envoy",
      "x-envoy-application": "app-a",
      "x-envoy-tenant": "t-1",
    }),
  ).toBe(200);
});

it("refuses a direct call that names another application with 403", async () =>
{
  expect(
    await call({
      authorization: "Bearer access-of-app-a",
      "x-envoy-application": "app-b",
      "x-envoy-tenant": "t-1",
    }),
  ).toBe(403);
});

it("refuses a call with a header that cannot be read, or a missing tenant, with 400", async () =>
{
  expect(await call({ authorization: "Bearer access-of-app-a", "x-envoy-tenant": "%E0%A4%A" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-app-a", "x-envoy-tenant": "" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-app-a" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-envoy", "x-envoy-tenant": "t-1" })).toBe(400);
});

it("refuses a missing or refused access with 401 and an unreadable provider with 503", async () =>
{
  expect(await call({ "x-envoy-tenant": "t-1" })).toBe(401);
  expect(await call({ authorization: "Bearer unknown", "x-envoy-tenant": "t-1" })).toBe(401);
  expect(await call({ authorization: "Bearer keys-down", "x-envoy-tenant": "t-1" })).toBe(503);
});

it("answers 404 anywhere but /mcp", async () =>
{
  const response = await fetch(url.replace("/mcp", "/other"));
  expect(response.status).toBe(404);
});

it("answers a call whose headers are about 20 KB, as Envoy's person, groups and members are", async () =>
{
  const groups = Array.from({ length: 200 }, (_, index) => `group-${String(index).padStart(60, "0")}`).join(
    ",",
  );
  expect(groups.length).toBeGreaterThan(12_000);
  const members = Array.from({ length: 150 }, (_, index) => `person-${String(index).padStart(60, "0")}`).join(
    ",",
  );
  expect(groups.length + members.length).toBeGreaterThan(20_000);
  expect(
    await call({
      authorization: "Bearer access-of-app-a",
      "x-envoy-tenant": "t-1",
      "x-envoy-person": "person-1",
      "x-envoy-group": "group-1",
      "x-envoy-person-groups": groups,
      "x-envoy-group-members": members,
    }),
  ).toBe(200);
});
