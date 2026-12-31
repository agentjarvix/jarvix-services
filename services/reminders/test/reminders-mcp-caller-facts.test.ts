import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  appAGroup,
  appAPerson,
  type Caller,
  type McpHarness,
  startHarness,
  throughRuntime,
  tool,
} from "./support/mcp-harness.ts";

let harness: McpHarness;

beforeAll(async () =>
{
  harness = await startHarness();
});

afterAll(async () =>
{
  await harness.close();
});

const SavedSchema = z.object({ saved: z.boolean(), reminder: z.object({ id: z.uuid() }).optional() });
const FindSchema = z.object({ reminders: z.array(z.object({ id: z.uuid(), title: z.string() })) });

function withHeaders(caller: Caller, headers: Record<string, string>): Caller
{
  return { access: caller.access, headers: { ...caller.headers, ...headers } };
}

const save = (caller: Caller, title: string) =>
  tool(harness, caller, "save_reminder", { newListName: "Casa", title }, SavedSchema);
const titles = async (caller: Caller): Promise<readonly string[]> =>
  (await tool(harness, caller, "find_reminders", { status: "OPEN" }, FindSchema)).reminders.map((item) =>
    item.title
  ).sort();
const keyOf = (...parts: readonly string[]): string =>
  JSON.stringify([JSON.stringify(["app-a", "customer-of-t-1", "t-1"]), ...parts]);

it("keeps the latest time zone of the person, and none when the header is absent", async () =>
{
  await tool(harness, appAPerson, "find_reminders", { status: "OPEN" }, FindSchema);
  expect(harness.store.zones.size).toBe(0);
  await tool(
    harness,
    withHeaders(appAPerson, { "x-jarvix-time-zone": "Europe/Lisbon" }),
    "find_reminders",
    { status: "OPEN" },
    FindSchema,
  );
  expect(harness.store.zones.get(keyOf("person-1"))).toBe("Europe/Lisbon");
  await tool(
    harness,
    withHeaders(appAPerson, { "x-jarvix-time-zone": "America/Recife" }),
    "find_reminders",
    { status: "OPEN" },
    FindSchema,
  );
  expect(harness.store.zones.get(keyOf("person-1"))).toBe("America/Recife");
  // A call that does not tell leaves what is kept.
  await tool(harness, appAPerson, "find_reminders", { status: "OPEN" }, FindSchema);
  expect(harness.store.zones.get(keyOf("person-1"))).toBe("America/Recife");
});

it("replaces a group's members when told, keeps them when not told and empties them when told none", async () =>
{
  const told = (members: string | undefined) =>
    tool(
      harness,
      withHeaders(appAGroup, members === undefined ? {} : { "x-jarvix-group-members": members }),
      "find_reminders",
      { status: "OPEN" },
      FindSchema,
    );
  await told("person-1,person-2");
  expect(harness.store.members.get(keyOf("group-1"))).toEqual(["person-1", "person-2"]);
  await told("person-2,person-3");
  expect(harness.store.members.get(keyOf("group-1"))).toEqual(["person-2", "person-3"]);
  await told(undefined);
  expect(harness.store.members.get(keyOf("group-1"))).toEqual(["person-2", "person-3"]);
  await told("");
  expect(harness.store.members.get(keyOf("group-1"))).toEqual([]);
});

it("names the group and every member in their own zone as whom an alert may reach, and the actor alone when none are kept", async () =>
{
  harness.store.savedFor.length = 0;
  await save(withHeaders(appAGroup, { "x-jarvix-group-members": "" }), "Sem membros");
  expect(harness.store.savedFor.at(-1)).toEqual([
    { ownerId: "group-1", recipientId: "group-1", timeZone: "America/Sao_Paulo" },
    { ownerId: "group-1", recipientId: "person-1", timeZone: "America/Recife" },
  ]);
  await tool(
    harness,
    withHeaders(appAGroup, {
      "x-jarvix-time-zone": "Europe/Lisbon",
      "x-jarvix-group-members": "person-1,person-2",
    }),
    "find_reminders",
    { status: "OPEN" },
    FindSchema,
  );
  await save(appAGroup, "Com membros");
  expect(harness.store.savedFor.at(-1)).toEqual([
    { ownerId: "group-1", recipientId: "group-1", timeZone: "America/Sao_Paulo" },
    { ownerId: "group-1", recipientId: "person-1", timeZone: "Europe/Lisbon" },
    { ownerId: "group-1", recipientId: "person-2", timeZone: "America/Sao_Paulo" },
  ]);
});

it("shows a person in two groups the lists of both in a direct call, and only their own when it names none", async () =>
{
  const groupOne = withHeaders(appAGroup, { "x-jarvix-group": "group-1" });
  const groupTwo = withHeaders(appAGroup, { "x-jarvix-group": "group-2" });
  await save(groupOne, "Do grupo um");
  await save(groupTwo, "Do grupo dois");
  await save(appAPerson, "Meu");
  const inBoth = withHeaders(appAPerson, { "x-jarvix-person-groups": "group-1,group-2" });
  expect(await titles(inBoth)).toEqual(expect.arrayContaining(["Do grupo dois", "Do grupo um", "Meu"]));
  expect(await titles(withHeaders(appAPerson, { "x-jarvix-person-groups": "group-2" }))).toEqual(
    expect.not.arrayContaining(["Do grupo um"]),
  );
  // Not told, or told none: as before, only the person's own.
  expect(await titles(appAPerson)).not.toContain("Do grupo um");
  expect(await titles(withHeaders(appAPerson, { "x-jarvix-person-groups": "" }))).not.toContain(
    "Do grupo dois",
  );
  // A call for a group sees that group's lists alone, whatever the groups of its person.
  expect(await titles(withHeaders(groupOne, { "x-jarvix-person-groups": "group-2" }))).not.toContain(
    "Do grupo dois",
  );
});

it("reads the same rows in a direct call and through the Runtime with the same headers, and never another platform's", async () =>
{
  const facts = {
    "x-jarvix-time-zone": "Europe/Lisbon",
    "x-jarvix-person-groups": "group-1,group-2",
  };
  const direct = await titles(withHeaders(appAPerson, facts));
  const through = await titles(withHeaders(throughRuntime, facts));
  expect(through).toEqual(direct);
  expect(direct.length).toBeGreaterThan(2);
  const other: Caller = {
    access: "access-of-app-b",
    headers: { "x-jarvix-tenant": "t-1", "x-jarvix-person": "person-1", ...facts },
  };
  expect(await titles(other)).toEqual([]);
});

it("does not let the run decide what a call may read", async () =>
{
  const capture = withHeaders(throughRuntime, {
    "x-jarvix-person-groups": "group-1",
    "x-jarvix-run": "CAPTURE",
  });
  const other = withHeaders(throughRuntime, { "x-jarvix-person-groups": "group-1", "x-jarvix-run": "REPLY" });
  expect(await titles(capture)).toEqual(await titles(other));
});
