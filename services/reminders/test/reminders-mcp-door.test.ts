import { AccessKeysUnavailable, AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { afterAll, beforeAll, expect, it } from "vitest";
import { remindersMcpHttpServer } from "../src/infrastructure/mcp/reminders-mcp-server.ts";
import { InMemoryReminders } from "./support/in-memory-reminders.ts";
import { noRoutines } from "./support/no-routines.ts";

/** Accesses made for this run, each naming the application it was issued to, so none is written in the code. */
const applicationOf = new Map<string, string>([
  ["access-of-app-a", "app-a"],
  ["access-of-jarvix-runtime", "jarvix-runtime"],
]);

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
    trustedClients: new Set(["jarvix-runtime"]),
    log: () => undefined,
    reminders: new InMemoryReminders(),
    routines: noRoutines,
    maximumActiveRoutines: 10,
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

it("answers a direct call that names its own tenant and, through the Runtime, one that names another application", async () =>
{
  expect(await call({ authorization: "Bearer access-of-app-a", "x-jarvix-tenant": "t-1" })).toBe(200);
  expect(
    await call({
      authorization: "Bearer access-of-app-a",
      "x-jarvix-application": "app-a",
      "x-jarvix-tenant": "t-1",
    }),
  )
    .toBe(200);
  expect(
    await call({
      authorization: "Bearer access-of-jarvix-runtime",
      "x-jarvix-application": "app-a",
      "x-jarvix-tenant": "t-1",
    }),
  ).toBe(200);
});

it("refuses a direct call that names another application with 403", async () =>
{
  expect(
    await call({
      authorization: "Bearer access-of-app-a",
      "x-jarvix-application": "app-b",
      "x-jarvix-tenant": "t-1",
    }),
  ).toBe(403);
});

it("refuses a call with a header that cannot be read, or a missing tenant, with 400", async () =>
{
  expect(await call({ authorization: "Bearer access-of-app-a", "x-jarvix-tenant": "%E0%A4%A" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-app-a", "x-jarvix-tenant": "" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-app-a" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-jarvix-runtime", "x-jarvix-tenant": "t-1" })).toBe(
    400,
  );
});

it("refuses a missing or refused access with 401 and an unreadable provider with 503", async () =>
{
  expect(await call({ "x-jarvix-tenant": "t-1" })).toBe(401);
  expect(await call({ authorization: "Bearer unknown", "x-jarvix-tenant": "t-1" })).toBe(401);
  expect(await call({ authorization: "Bearer keys-down", "x-jarvix-tenant": "t-1" })).toBe(503);
});

it("answers 404 anywhere but /mcp", async () =>
{
  const response = await fetch(url.replace("/mcp", "/other"));
  expect(response.status).toBe(404);
});

it("answers a call whose headers are about 20 KB, as the Runtime's person, groups and members are", async () =>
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
      "x-jarvix-tenant": "t-1",
      "x-jarvix-person": "person-1",
      "x-jarvix-group": "group-1",
      "x-jarvix-person-groups": groups,
      "x-jarvix-group-members": members,
    }),
  ).toBe(200);
});
