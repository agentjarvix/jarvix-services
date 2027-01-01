import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  appAPerson,
  type Caller,
  connect,
  type McpHarness,
  startHarness,
  tool,
} from "./support/mcp-harness.ts";

const ErasedSchema = z.object({ erased: z.literal(true) });

let harness: McpHarness;
beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

/** The platform's own call about a deleted group: it names no person and no group. */
const onNobodysBehalf: Caller = { access: appAPerson.access, headers: { "x-jarvix-tenant": "t-1" } };

/** The platform's own call for a whole customer: it names the platform and the customer, and no agent. */
const wholeCustomer = { "x-jarvix-platform": "app-a", "x-jarvix-tenant": "customer-of-t-1" };

async function connectWith(url: URL, headers: Record<string, string>): Promise<Client>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${appAPerson.access}`, ...headers } },
    }),
  );
  return client;
}

/** The status of a call's first answer, for one that the door refuses before any tool. */
async function statusOf(url: URL, headers: Record<string, string>): Promise<number>
{
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${appAPerson.access}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await response.body?.cancel();
  return response.status;
}

it("erases a deleted group for the platform and agent of the call, and again with no change", async () =>
{
  expect(await tool(harness, onNobodysBehalf, "erase_group", { groupId: "chat-1:group@g.us" }, ErasedSchema))
    .toEqual({ erased: true });
  expect(await tool(harness, onNobodysBehalf, "erase_group", { groupId: "chat-1:group@g.us" }, ErasedSchema))
    .toEqual({ erased: true });
  expect(harness.store.erasedGroups.map((item) => item.groupId)).toEqual([
    "chat-1:group@g.us",
    "chat-1:group@g.us",
  ]);
  expect(harness.store.erasedGroups[0]?.scope.agentId).toBe("t-1");
});

it("is served to the platform's path only, and takes nothing but the group", async () =>
{
  const model = await connect(harness, appAPerson, "MODEL");
  try
  {
    await expect(model.callTool({ name: "erase_group", arguments: { groupId: "g" } })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await model.close();
  }
  const platform = await connect(harness, appAPerson, "PLATFORM");
  try
  {
    expect((await platform.callTool({ name: "erase_group", arguments: { groupId: "" } })).isError).toBe(
      true,
    );
    expect(
      (await platform.callTool({ name: "erase_group", arguments: { groupId: "g", personId: "p" } }))
        .isError,
    )
      .toBe(true);
  }
  finally
  {
    await platform.close();
  }
});

it("erases a person for the platform and agent of the call, again with no change, and takes nothing but the person", async () =>
{
  expect(await tool(harness, onNobodysBehalf, "erase_person", { personId: "person-1" }, ErasedSchema))
    .toEqual({ erased: true });
  expect(await tool(harness, onNobodysBehalf, "erase_person", { personId: "person-1" }, ErasedSchema))
    .toEqual({ erased: true });
  expect(harness.store.erasedPeople.map((item) => item.personId)).toEqual(["person-1", "person-1"]);
  expect(harness.store.erasedPeople[0]?.scope.agentId).toBe("t-1");
  const model = await connect(harness, appAPerson, "MODEL");
  try
  {
    await expect(model.callTool({ name: "erase_person", arguments: { personId: "p" } })).rejects
      .toMatchObject({
        code: -32602,
      });
  }
  finally
  {
    await model.close();
  }
  const platform = await connect(harness, appAPerson, "PLATFORM");
  try
  {
    expect((await platform.callTool({ name: "erase_person", arguments: { personId: "" } })).isError).toBe(
      true,
    );
    expect(
      (await platform.callTool({ name: "erase_person", arguments: { personId: "p", groupId: "g" } }))
        .isError,
    ).toBe(true);
  }
  finally
  {
    await platform.close();
  }
});

it("erases an agent for the platform and agent of the call, again with no change, and only on the platform's path", async () =>
{
  expect(await tool(harness, onNobodysBehalf, "erase_agent", {}, ErasedSchema)).toEqual({ erased: true });
  expect(await tool(harness, onNobodysBehalf, "erase_agent", {}, ErasedSchema)).toEqual({ erased: true });
  expect(harness.store.erasedAgents.map((scope) => scope.agentId)).toEqual(["t-1", "t-1"]);
  const model = await connect(harness, appAPerson, "MODEL");
  try
  {
    await expect(model.callTool({ name: "erase_agent", arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await model.close();
  }
  const platform = await connect(harness, appAPerson, "PLATFORM");
  try
  {
    expect((await platform.callTool({ name: "erase_agent", arguments: { agentId: "t-2" } })).isError)
      .toBe(true);
  }
  finally
  {
    await platform.close();
  }
});

it("erases a customer for the platform and customer of the call, with or without an agent, again with no change, and only on the platform's path", async () =>
{
  expect(await tool(harness, onNobodysBehalf, "erase_tenant", {}, ErasedSchema)).toEqual({ erased: true });
  const whole = await connectWith(harness.platformUrl, wholeCustomer);
  try
  {
    for (const time of ["first", "second"])
    {
      const erased = await whole.callTool({ name: "erase_tenant", arguments: {} });
      expect(erased.structuredContent, time).toEqual({ erased: true });
    }
    expect(
      (await whole.callTool({ name: "erase_tenant", arguments: { tenantId: "customer-of-t-2" } })).isError,
    )
      .toBe(true);
  }
  finally
  {
    await whole.close();
  }
  const scope = { platformId: "app-a", tenantId: "customer-of-t-1" };
  expect(harness.store.erasedTenants).toEqual([scope, scope, scope]);
  const model = await connect(harness, appAPerson, "MODEL");
  try
  {
    await expect(model.callTool({ name: "erase_tenant", arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });
  }
  finally
  {
    await model.close();
  }
});

it("refuses every other platform tool in a call that names no agent, and such a call on the model's path or with no customer", async () =>
{
  const id = "00000000-0000-4000-8000-000000000001";
  const inputs: Readonly<Record<string, Record<string, unknown>>> = {
    ask_proposals: { askedAt: "2026-12-24T12:00:00Z" },
    complete_work_reminders: { reminderId: null, caseId: id },
    discard_proposals: { reminderIds: [id] },
    erase_agent: {},
    erase_group: { groupId: "group-1" },
    erase_person: { personId: "person-1" },
    fire_talk_alerts: { talkedPersonId: "person-2", talkedProviderId: null },
    link_work_reminder: { reminderId: id, caseId: id },
    record_routine_run: {
      routineId: id,
      runId: id,
      outcome: "UNCHANGED",
      hasReport: false,
      keepForNextTime: null,
    },
    set_work_reminders_open: { caseId: id, open: true },
  };
  const before = harness.store.erasedAgents.length;
  // The call names a person too, so what refuses it is the missing agent and nothing else.
  const whole = await connectWith(harness.platformUrl, { ...wholeCustomer, "x-jarvix-person": "person-1" });
  try
  {
    const offered = (await whole.listTools()).tools.map((item) => item.name).sort();
    expect(offered).toEqual([...Object.keys(inputs), "erase_tenant"].sort());
    for (const [name, input] of Object.entries(inputs))
    {
      const answer = await whole.callTool({ name, arguments: input });
      expect(answer.isError, name).toBe(true);
      expect(JSON.stringify(answer.content), name).toContain("The call must name the agent");
    }
  }
  finally
  {
    await whole.close();
  }
  expect(harness.store.erasedAgents).toHaveLength(before);
  expect(await statusOf(harness.url, wholeCustomer)).toBe(400);
  const { "x-jarvix-tenant": _customer, ...noCustomer } = wholeCustomer;
  expect(await statusOf(harness.platformUrl, noCustomer)).toBe(400);
});
