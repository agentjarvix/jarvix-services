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
