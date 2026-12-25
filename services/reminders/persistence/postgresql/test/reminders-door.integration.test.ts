import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { ReminderEventSchema } from "../../../src/application/notices/reminder-events.ts";
import type { ReminderNoticeSender } from "../../../src/application/notices/reminder-notice-delivery.ts";
import { sweepDueReminders } from "../../../src/application/notices/reminder-sweep.ts";
import { remindersMcpHttpServer } from "../../../src/infrastructure/mcp/reminders-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlReminders } from "../../../src/infrastructure/postgresql/reminder/postgresql-reminders.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The door of the service on its real store: what a tool writes is what the sweep later notifies. */
const defaultZone = "America/Sao_Paulo";
const applicationId = `app-${randomUUID()}`;
const person = "person-door";

const SavedSchema = z.looseObject({
  saved: z.boolean(),
  reminder: z.looseObject({ id: z.uuid() }).optional(),
});
const FoundSchema = z.looseObject({ reminders: z.array(z.looseObject({ id: z.uuid(), title: z.string() })) });
const CompletedSchema = z.looseObject({ completed: z.boolean() });

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let store: PostgreSqlReminders;
let url: URL;
let close: () => Promise<void>;

const verify: AccessVerifier = (access) =>
  access === "access-of-app"
    ? Promise.resolve(applicationId)
    : Promise.reject(new AccessRefused("signature"));

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  database = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("reminders") }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  store = new PostgreSqlReminders(database);
  const server = remindersMcpHttpServer({
    verify,
    trustedClients: new Set(),
    log: () => undefined,
    reminders: store,
    now: () => new Date(),
    timeZone: defaultZone,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}/mcp`);
  close = () => new Promise((resolve) => server.close(() => resolve()));
}, 300000);

afterAll(async () =>
{
  await close();
  await database.destroy();
  await environment.stop();
}, 300000);

async function tool<Schema extends z.ZodType>(
  tenant: string,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          authorization: "Bearer access-of-app",
          "x-jarvix-tenant": tenant,
          "x-jarvix-person": person,
        },
      },
    }),
  );
  try
  {
    return schema.parse((await client.callTool({ name, arguments: input })).structuredContent);
  }
  finally
  {
    await client.close();
  }
}

it("keeps what save_reminder wrote, shows it to its tenant only, notifies it once at its alert, and takes it back when completed", async () =>
{
  const tenant = `tenant-${randomUUID()}`;
  const other = `tenant-${randomUUID()}`;
  const saved = await tool(tenant, "save_reminder", {
    newListName: "Casa",
    title: "Pagar o condomínio",
    alerts: [{ kind: "AT", at: "2999-01-05T09:00" }],
  }, SavedSchema);
  expect(saved.saved).toBe(true);
  const id = saved.reminder?.id ?? "";
  const open = await tool(tenant, "find_reminders", { status: "OPEN" }, FoundSchema);
  expect(open.reminders.map((item) => item.title)).toEqual(["Pagar o condomínio"]);
  expect((await tool(other, "find_reminders", { status: "OPEN" }, FoundSchema)).reminders).toEqual([]);

  const sent: string[] = [];
  const delivering: ReminderNoticeSender = (notice) =>
  {
    sent.push(notice.body);
    return Promise.resolve({ delivery: { failure: null, status: 200 }, retryAt: null });
  };
  const sweep = (now: Date) =>
    sweepDueReminders(store, () => delivering, now, 50, defaultZone, () => undefined, () => undefined);
  // Before the alert nothing is due; after it, the tenant's one notice goes out and a second sweep finds none.
  expect(await sweep(new Date("2999-01-05T11:00:00Z"))).toMatchObject({ notified: 0, sent: 0 });
  const after = new Date("2999-01-05T13:30:00Z");
  expect(await sweep(after)).toMatchObject({ notified: 1, sent: 1, failed: 0 });
  expect(await sweep(new Date(after.getTime() + 60000))).toMatchObject({ notified: 0, sent: 0 });
  expect(sent).toHaveLength(1);
  const event = ReminderEventSchema.parse(JSON.parse(sent[0] ?? "{}"));
  expect(event.event).toBe("reminder.due");
  expect(sent[0]).toContain(id);

  expect(await tool(tenant, "complete_reminder", { reminderId: id }, CompletedSchema)).toMatchObject({
    completed: true,
  });
  expect((await tool(tenant, "find_reminders", { status: "OPEN" }, FoundSchema)).reminders).toEqual([]);
});
