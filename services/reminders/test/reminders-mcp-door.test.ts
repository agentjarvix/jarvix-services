import { AccessKeysUnavailable, AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { afterAll, beforeAll, expect, it } from "vitest";
import { remindersMcpHttpServer } from "../src/infrastructure/mcp/reminders-mcp-server.ts";
import { InMemoryReminders } from "./support/in-memory-reminders.ts";
import { noRoutines } from "./support/no-routines.ts";

/** Accesses made for this run, each naming the platform it was issued to, so none is written in the code. */
const platformOf = new Map<string, string>([
  ["access-of-app-a", "app-a"],
  ["access-of-jarvix-runtime", "jarvix-runtime"],
]);

const verify: AccessVerifier = (access) =>
{
  if (access === "keys-down") return Promise.reject(new AccessKeysUnavailable(new Error("down")));
  const platformId = platformOf.get(access);
  return platformId === undefined
    ? Promise.reject(new AccessRefused("signature"))
    : Promise.resolve(platformId);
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

const own = { "x-jarvix-platform": "app-a", "x-jarvix-tenant": "customer-1", "x-jarvix-agent": "t-1" };

it("answers a direct call that names its own platform, customer and agent and, through the Runtime, one that names another platform", async () =>
{
  expect(await call({ authorization: "Bearer access-of-app-a", ...own })).toBe(200);
  expect(await call({ authorization: "Bearer access-of-jarvix-runtime", ...own })).toBe(200);
});

it("refuses a direct call that names another platform with 403", async () =>
{
  expect(await call({ authorization: "Bearer access-of-app-a", ...own, "x-jarvix-platform": "app-b" })).toBe(
    403,
  );
});

it("refuses a call with a header that cannot be read, or a missing agent, with 400", async () =>
{
  expect(await call({ authorization: "Bearer access-of-app-a", ...own, "x-jarvix-agent": "%E0%A4%A" })).toBe(
    400,
  );
  expect(await call({ authorization: "Bearer access-of-app-a", ...own, "x-jarvix-agent": "" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-app-a" })).toBe(400);
  const { "x-jarvix-agent": _agent, ...withoutAgent } = own;
  expect(await call({ authorization: "Bearer access-of-app-a", ...withoutAgent })).toBe(400);
});

it("refuses a call that names no customer with 400, and never reads the agent as the customer", async () =>
{
  const { "x-jarvix-tenant": _customer, ...withoutCustomer } = own;
  expect(await call({ authorization: "Bearer access-of-app-a", ...withoutCustomer })).toBe(400);
  // A call of the earlier kind carries the agent's id as its tenant header and names no customer.
  expect(await call({ authorization: "Bearer access-of-app-a", "x-jarvix-tenant": "t-1" })).toBe(400);
  expect(await call({ authorization: "Bearer access-of-jarvix-runtime", "x-jarvix-tenant": "t-1" })).toBe(
    400,
  );
});

it("refuses a missing or refused access with 401 and an unreadable provider with 503", async () =>
{
  expect(await call({ ...own })).toBe(401);
  expect(await call({ authorization: "Bearer unknown", ...own })).toBe(401);
  expect(await call({ authorization: "Bearer keys-down", ...own })).toBe(503);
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
      ...own,
      "x-jarvix-person": "person-1",
      "x-jarvix-group": "group-1",
      "x-jarvix-person-groups": groups,
      "x-jarvix-group-members": members,
    }),
  ).toBe(200);
});
