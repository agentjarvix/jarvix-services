import { AccessRefused, type AccessVerifier } from "@jarvix/sdk/access";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { remindersMcpHttpServer } from "../src/infrastructure/mcp/reminders-mcp-server.ts";
import type { ToolResultSize } from "../src/infrastructure/mcp/tool-result-size.ts";
import { InMemoryReminders } from "./support/in-memory-reminders.ts";

/** Accesses made for this run, each naming the application it was issued to. */
const applicationOf = new Map<string, string>([
  ["access-of-app-a", "app-a"],
  ["access-of-app-b", "app-b"],
  ["access-of-envoy", "envoy"],
]);
const verify: AccessVerifier = (access) =>
{
  const applicationId = applicationOf.get(access);
  return applicationId === undefined
    ? Promise.reject(new AccessRefused("signature"))
    : Promise.resolve(applicationId);
};

const store = new InMemoryReminders();
const logged: ToolResultSize[] = [];
let url: URL;
let close: () => Promise<void>;
/** A moment well before the alerts of the tests, as a clock that never moves. */
const now = new Date("2026-12-24T12:00:00Z");

beforeAll(async () =>
{
  const server = remindersMcpHttpServer({
    verify,
    trustedClients: new Set(["envoy"]),
    log: (size) => logged.push(size),
    reminders: store,
    now: () => now,
    timeZone: "America/Sao_Paulo",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}/mcp`);
  close = () => new Promise((resolve) => server.close(() => resolve()));
});

afterAll(async () =>
{
  await close();
});

/** One call of a caller: its access and the headers that say for whom it is made. */
interface Caller
{
  readonly access: string;
  readonly headers: Record<string, string>;
}

const appAPerson: Caller = {
  access: "access-of-app-a",
  headers: { "x-envoy-tenant": "t-1", "x-envoy-person": "person-1" },
};
const appAGroup: Caller = {
  access: "access-of-app-a",
  headers: { "x-envoy-tenant": "t-1", "x-envoy-person": "person-1", "x-envoy-group": "group-1" },
};
const throughEnvoy: Caller = {
  access: "access-of-envoy",
  headers: {
    "x-envoy-application": "app-a",
    "x-envoy-tenant": "t-1",
    "x-envoy-person": "person-1",
    "x-envoy-run": "CAPTURE",
  },
};
const appBSameIds: Caller = {
  access: "access-of-app-b",
  headers: { "x-envoy-tenant": "t-1", "x-envoy-person": "person-1" },
};

const ReminderListSchema = z.object({ reminders: z.array(z.object({ id: z.uuid(), title: z.string() })) });
const SavedSchema = z.object({
  saved: z.boolean(),
  reminder: z.object({ id: z.uuid(), title: z.string() }).optional(),
  list: z.object({ id: z.uuid() }).optional(),
  reason: z.string().optional(),
  refused: z.string().optional(),
});
const DeletedSchema = z.object({ deleted: z.boolean(), refused: z.string().optional() });
const CompletedSchema = z.object({ completed: z.boolean(), refused: z.string().optional() });
const OfferedSchema = z.object({ offered: z.boolean(), refused: z.string().optional() });

async function tool<Schema extends z.ZodType>(
  caller: Caller,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${caller.access}`, ...caller.headers } },
    }),
  );
  try
  {
    const result = await client.callTool({ name, arguments: input });
    return schema.parse(result.structuredContent);
  }
  finally
  {
    await client.close();
  }
}

const save = (caller: Caller, input: Record<string, unknown>) =>
  tool(caller, "save_reminder", { newListName: "Casa", ...input }, SavedSchema);
const find = (caller: Caller) => tool(caller, "find_reminders", { status: "OPEN" }, ReminderListSchema);

it("reads the same rows in a direct call and through Envoy", async () =>
{
  const saved = await save(appAPerson, { title: "Pagar o condomínio" });
  expect(saved.saved).toBe(true);
  const direct = await find(appAPerson);
  const through = await find(throughEnvoy);
  expect(direct.reminders.map((item) => item.title)).toEqual(["Pagar o condomínio"]);
  expect(through).toEqual(direct);
});

it("never returns another application's data, even with the same tenant and person ids", async () =>
{
  const own = (await find(appAPerson)).reminders[0];
  if (own === undefined) throw new Error("The reminder is missing");
  expect((await find(appBSameIds)).reminders).toEqual([]);
  expect(await tool(appBSameIds, "complete_reminder", { reminderId: own.id }, CompletedSchema)).toMatchObject(
    {
      completed: false,
    },
  );
  expect(
    await tool(appBSameIds, "delete_reminder", { reminderId: own.id }, DeletedSchema),
  )
    .toMatchObject({ deleted: false });
  expect((await find(appAPerson)).reminders).toHaveLength(1);
});

it("completes the reminder whose id it was given, whatever else changed since it was read", async () =>
{
  const other = await save(appAPerson, { title: "Comprar pão" });
  const found = (await find(appAPerson)).reminders;
  const target = found.find((item) => item.title === "Comprar pão");
  if (target === undefined) throw new Error("The reminder is missing");
  // Another reminder appears and one before it goes away between the read and the complete.
  await save(appAPerson, { title: "Outra coisa" });
  const first = found.find((item) => item.title === "Pagar o condomínio");
  if (first !== undefined)
  {
    await tool(appAPerson, "delete_reminder", { reminderId: first.id }, DeletedSchema);
  }
  expect(await tool(appAPerson, "complete_reminder", { reminderId: target.id }, CompletedSchema))
    .toMatchObject({
      completed: true,
    });
  const open = (await find(appAPerson)).reminders.map((item) => item.title);
  expect(open).toContain("Outra coisa");
  expect(open).not.toContain("Comprar pão");
  expect(other.reminder?.id).toBe(target.id);
});

it("keeps a group's lists apart from the person's own, and runs shape nothing", async () =>
{
  await save(appAGroup, { title: "Do grupo" });
  expect((await find(appAGroup)).reminders.map((item) => item.title)).toEqual(["Do grupo"]);
  expect((await find(appAPerson)).reminders.map((item) => item.title)).not.toContain("Do grupo");
  // The run is information: a call through Envoy for a capture run deletes as well as any other.
  const mine = (await find(throughEnvoy)).reminders[0];
  if (mine === undefined) throw new Error("The reminder is missing");
  expect(
    await tool(throughEnvoy, "delete_reminder", { reminderId: mine.id }, DeletedSchema),
  )
    .toMatchObject({ deleted: true });
});

it("refuses a call on nobody's behalf, and an alert that is already past", async () =>
{
  const nobody: Caller = { access: "access-of-app-a", headers: { "x-envoy-tenant": "t-1" } };
  expect(await save(nobody, { title: "Sem pessoa" })).toMatchObject({ saved: false });
  const past = await save(appAPerson, {
    title: "Passado",
    dueDate: "2026-12-01",
    dueTime: "09:00",
    alerts: [{ kind: "AT", at: "2026-12-01T09:00", insistUntilConfirmed: false }],
  });
  expect(past).toMatchObject({ saved: false, reason: "NOT_IN_THE_FUTURE" });
});

it("returns at most 50 open reminders and logs the cut and each size, never the text", async () =>
{
  const crowded: Caller = {
    access: "access-of-app-a",
    headers: { "x-envoy-tenant": "t-crowded", "x-envoy-person": "person-9" },
  };
  for (let index = 0; index < 52; index += 1) await save(crowded, { title: `Item ${String(index)}` });
  logged.length = 0;
  expect((await find(crowded)).reminders).toHaveLength(50);
  const found = logged.find((entry) => entry.tool === "find_reminders");
  expect(found).toMatchObject({ tool: "find_reminders", limited: 50 });
  expect(found?.bytes).toBeGreaterThan(0);
  expect(JSON.stringify(logged)).not.toContain("Item");
});

it("offers a pending item only for a group member's input", async () =>
{
  const offer = {
    sourceMessageId: "message-1",
    title: "Voltar ao lead",
    status: null,
    listName: "Pendências",
  };
  expect(await tool(appAPerson, "offer_reminder", offer, OfferedSchema)).toMatchObject({ offered: false });
  expect(await tool(appAGroup, "offer_reminder", offer, OfferedSchema)).toEqual({ offered: true });
  expect(store.offers).toEqual([{
    senderId: "person-1",
    groupId: "group-1",
    sourceMessageId: "message-1",
    title: "Voltar ao lead",
    status: null,
    listName: "Pendências",
  }]);
});
