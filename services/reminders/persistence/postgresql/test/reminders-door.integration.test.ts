import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { ReminderEventSchema } from "../../../src/application/notices/reminder-events.ts";
import type { ReminderNoticeSender } from "../../../src/application/notices/reminder-notice-delivery.ts";
import { sweepDueReminders } from "../../../src/application/notices/reminder-sweep.ts";
import type { ReminderScope } from "../../../src/domain/repositories/reminder/i-reminder-repository.ts";
import { remindersMcpHttpServer } from "../../../src/infrastructure/mcp/reminders-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlReminders } from "../../../src/infrastructure/postgresql/reminder/postgresql-reminders.ts";
import { PostgreSqlRoutines } from "../../../src/infrastructure/postgresql/routine/postgresql-routines.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** The door of the service on its real store: what a tool writes is what the sweep later notifies. */
const defaultZone = "America/Sao_Paulo";
const platformId = `app-${randomUUID()}`;
const person = "person-door";

const SavedSchema = z.looseObject({
  saved: z.boolean(),
  reminder: z.looseObject({ id: z.uuid() }).optional(),
});
const FoundSchema = z.looseObject({ reminders: z.array(z.looseObject({ id: z.uuid(), title: z.string() })) });
const LinkedSchema = z.looseObject({ status: z.string() });
const WorkCompletedSchema = z.looseObject({ completed: z.array(z.uuid()) });
const CompletedSchema = z.looseObject({ completed: z.boolean() });

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let store: PostgreSqlReminders;
let owner: pg.Pool;
let url: URL;
let close: () => Promise<void>;

const verify: AccessVerifier = (access) =>
  access === "access-of-app"
    ? Promise.resolve(platformId)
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
  owner = new pg.Pool({ connectionString: environment.connectionUrl("reminders_owner") });
  store = new PostgreSqlReminders(database);
  const server = remindersMcpHttpServer({
    verify,
    trustedClients: new Set(),
    log: () => undefined,
    reminders: store,
    routines: new PostgreSqlRoutines(database),
    maximumActiveRoutines: 10,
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
  await owner.end();
  await database.destroy();
  await environment.stop();
}, 300000);

async function tool<Schema extends z.ZodType>(
  agent: string,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
  surface: "MODEL" | "PLATFORM" = "MODEL",
): Promise<z.infer<Schema>>
{
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(surface === "PLATFORM" ? new URL("/mcp/platform", url) : url, {
      requestInit: {
        headers: {
          authorization: "Bearer access-of-app",
          "x-jarvix-platform": platformId,
          "x-jarvix-tenant": `customer-of-${agent}`,
          "x-jarvix-agent": agent,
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

it("keeps what save_reminder wrote, shows it to its agent only, notifies it once at its alert, and takes it back when completed", async () =>
{
  const agent = `tenant-${randomUUID()}`;
  const other = `tenant-${randomUUID()}`;
  const saved = await tool(agent, "save_reminder", {
    newListName: "Casa",
    title: "Pagar o condomínio",
    alerts: [{ kind: "AT", at: "2999-01-05T09:00" }],
  }, SavedSchema);
  expect(saved.saved).toBe(true);
  const id = saved.reminder?.id ?? "";
  const open = await tool(agent, "find_reminders", { status: "OPEN" }, FoundSchema);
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
  // Before the alert nothing is due; after it, the agent's one notice goes out and a second sweep finds none.
  expect(await sweep(new Date("2999-01-05T11:00:00Z"))).toMatchObject({ notified: 0, sent: 0 });
  const after = new Date("2999-01-05T13:30:00Z");
  expect(await sweep(after)).toMatchObject({ notified: 1, sent: 1, failed: 0 });
  expect(await sweep(new Date(after.getTime() + 60000))).toMatchObject({ notified: 0, sent: 0 });
  expect(sent).toHaveLength(1);
  const event = ReminderEventSchema.parse(JSON.parse(sent[0] ?? "{}"));
  expect(event.event).toBe("reminder.due");
  expect(sent[0]).toContain(id);

  expect(await tool(agent, "complete_reminder", { reminderId: id }, CompletedSchema)).toMatchObject({
    completed: true,
  });
  expect((await tool(agent, "find_reminders", { status: "OPEN" }, FoundSchema)).reminders).toEqual([]);
});

interface TotalRow
{
  readonly total: string;
}

it("completes the Reminder linked to the work that resolved, with its alert row, and leaves one saved in a conversation open with its row, for this work and for another", async () =>
{
  const agent = `tenant-${randomUUID()}`;
  const alerts = [{ kind: "AT", at: "2999-01-05T09:00" }];
  const linked = await tool(
    agent,
    "save_reminder",
    { newListName: "Casa", title: "Do the work", alerts },
    SavedSchema,
  );
  const plain = await tool(
    agent,
    "save_reminder",
    { newListName: "Casa", title: "Beber água", alerts },
    SavedSchema,
  );
  const linkedId = linked.reminder?.id ?? "";
  const plainId = plain.reminder?.id ?? "";
  const work = randomUUID();
  await tool(
    agent,
    "link_work_reminder",
    { reminderId: linkedId, caseId: work },
    LinkedSchema,
    "PLATFORM",
  );
  const rows = async (reminderId: string): Promise<number> =>
    Number(
      (await owner.query<TotalRow>("SELECT count(*) AS total FROM reminder_alert WHERE reminder_id = $1", [
        reminderId,
      ])).rows[0]?.total,
    );
  const open = async (): Promise<readonly string[]> =>
    (await tool(agent, "find_reminders", { status: "OPEN" }, FoundSchema)).reminders.map((item) => item.id)
      .sort();
  const resolve = (caseId: string) =>
    tool(agent, "complete_work_reminders", { reminderId: null, caseId }, WorkCompletedSchema, "PLATFORM");
  expect([await rows(linkedId), await rows(plainId)]).toEqual([1, 1]);

  // A work that is neither Reminder's changes nothing.
  expect((await resolve(randomUUID())).completed).toEqual([]);
  expect(await open()).toEqual([linkedId, plainId].sort());
  expect([await rows(linkedId), await rows(plainId)]).toEqual([1, 1]);

  // The work the one Reminder was linked to completes it and its row, and only it.
  expect((await resolve(work)).completed).toEqual([linkedId]);
  expect(await open()).toEqual([plainId]);
  expect([await rows(linkedId), await rows(plainId)]).toEqual([0, 1]);
});

const ErasedAgentSchema = z.looseObject({ erased: z.literal(true) });

interface CountRow
{
  readonly count: number;
}

const agentTables = [
  "reminder_list",
  "reminder",
  "reminder_alert",
  "reminder_talk_alert",
  "reminder_notice",
  "reminder_person_zone",
  "reminder_group_member",
] as const;

async function rowsOf(agent: string): Promise<number>
{
  let total = 0;
  for (const table of agentTables)
  {
    const counted = await owner.query<CountRow>(
      `SELECT count(*)::int AS count FROM ${table} WHERE agent_id = $1`,
      [
        agent,
      ],
    );
    total += counted.rows[0]?.count ?? 0;
  }
  return total;
}

it("erases a agent with everything it holds, leaves the other agent as it was, and asking again changes nothing", async () =>
{
  const gone = `tenant-${randomUUID()}`;
  const kept = `tenant-${randomUUID()}`;
  for (const agent of [gone, kept])
  {
    await tool(agent, "save_reminder", {
      newListName: "Casa",
      title: "Pagar a luz",
      alerts: [{ kind: "AT", at: "2999-01-05T09:00" }],
    }, SavedSchema);
    await owner.query(
      `INSERT INTO reminder_person_zone (platform_id, tenant_id, agent_id, person_id, time_zone) VALUES ($1, $2, $3, 'person-1', 'America/Sao_Paulo')`,
      [platformId, `customer-of-${agent}`, agent],
    );
    await owner.query(
      `INSERT INTO reminder_group_member (platform_id, tenant_id, agent_id, group_id, person_id) VALUES ($1, $2, $3, 'group-1', 'person-1')`,
      [platformId, `customer-of-${agent}`, agent],
    );
    await owner.query(
      `INSERT INTO reminder_notice (id, platform_id, tenant_id, agent_id, body) VALUES ($1, $2, $3, $4, '{}')`,
      [randomUUID(), platformId, `customer-of-${agent}`, agent],
    );
    await owner.query(
      `INSERT INTO reminder_talk_alert (platform_id, tenant_id, agent_id, reminder_id, alert_index, recipient_id, target_person_id)
       SELECT platform_id, tenant_id, agent_id, id, 1, 'person-1', 'person-2' FROM reminder WHERE agent_id = $1`,
      [agent],
    );
  }
  const before = await rowsOf(kept);
  expect(before).toBeGreaterThanOrEqual(7);
  expect(await tool(gone, "erase_agent", {}, ErasedAgentSchema, "PLATFORM")).toEqual({ erased: true });
  expect(await rowsOf(gone)).toBe(0);
  expect(await rowsOf(kept)).toBe(before);
  expect((await tool(kept, "find_reminders", { status: "OPEN" }, FoundSchema)).reminders).toHaveLength(1);
  expect(await tool(gone, "erase_agent", {}, ErasedAgentSchema, "PLATFORM")).toEqual({ erased: true });
  expect(await rowsOf(kept)).toBe(before);
});

/** Every table that keeps what is a customer's. */
const tenantTables = [...agentTables, "routine"] as const;

interface TableRow
{
  readonly name: string;
}

/** One row in every table for that platform, customer and agent. */
async function seed(scope: ReminderScope): Promise<void>
{
  const ids = [scope.platformId, scope.tenantId, scope.agentId];
  const list = randomUUID();
  const reminder = randomUUID();
  await owner.query(
    `INSERT INTO reminder_list (platform_id, tenant_id, agent_id, id, owner_id, owner_kind, name)
      VALUES ($1, $2, $3, $4, 'ana', 'PERSON', 'Casa')`,
    [...ids, list],
  );
  await owner.query(
    `INSERT INTO reminder (platform_id, tenant_id, agent_id, id, list_id, title) VALUES ($1, $2, $3, $4, $5, 'Pagar a luz')`,
    [...ids, reminder, list],
  );
  await owner.query(
    `INSERT INTO reminder_alert (platform_id, tenant_id, agent_id, reminder_id, recipient_id, due_at,
      insist_until_confirmed, idempotency_key) VALUES ($1, $2, $3, $4, 'ana', '2999-01-01T12:00:00Z', false, $5)`,
    [...ids, reminder, `alert:${reminder}`],
  );
  await owner.query(
    `INSERT INTO reminder_talk_alert (platform_id, tenant_id, agent_id, reminder_id, alert_index, recipient_id,
      target_person_id) VALUES ($1, $2, $3, $4, 0, 'ana', 'bia')`,
    [...ids, reminder],
  );
  await owner.query(
    `INSERT INTO reminder_notice (platform_id, tenant_id, agent_id, id, body) VALUES ($1, $2, $3, $4, '{}')`,
    [...ids, randomUUID()],
  );
  await owner.query(
    `INSERT INTO reminder_person_zone (platform_id, tenant_id, agent_id, person_id, time_zone)
      VALUES ($1, $2, $3, 'ana', 'UTC')`,
    ids,
  );
  await owner.query(
    `INSERT INTO reminder_group_member (platform_id, tenant_id, agent_id, group_id, person_id)
      VALUES ($1, $2, $3, 'casa', 'ana')`,
    ids,
  );
  await owner.query(
    `INSERT INTO routine (platform_id, tenant_id, agent_id, owner_id, owner_kind, created_by_id, name, instructions,
      starts_on, run_time, recurrence, time_zone, next_run_at) VALUES ($1, $2, $3, 'ana', 'PERSON', 'ana', 'Resumo',
      'Faça o resumo', '2999-01-01', '09:00', '{"frequency":"DAILY","interval":1}', 'UTC', '2999-01-01T09:00:00Z')`,
    ids,
  );
}

/** How many rows each table keeps for that platform, customer and agent, in the order of the tables. */
async function keptBy(scope: ReminderScope): Promise<readonly number[]>
{
  const counts: number[] = [];
  for (const table of tenantTables)
  {
    const { rows } = await owner.query<CountRow>(
      `SELECT count(*)::int AS count FROM ${table} WHERE platform_id = $1 AND tenant_id = $2 AND agent_id = $3`,
      [scope.platformId, scope.tenantId, scope.agentId],
    );
    counts.push(rows[0]?.count ?? 0);
  }
  return counts;
}

it("erases a customer in a call that names no agent: every agent's rows go, another customer's and another platform's with the same ids stay, and asking again changes nothing", async () =>
{
  const first = { platformId, tenantId: `customer-${randomUUID()}`, agentId: "agent-1" };
  const gone = [first, { ...first, agentId: "agent-2" }];
  const kept = [
    { ...first, tenantId: `customer-${randomUUID()}` },
    { ...first, platformId: `app-${randomUUID()}` },
  ];
  for (const scope of [...gone, ...kept]) await seed(scope);
  const one = tenantTables.map(() => 1);
  const none = tenantTables.map(() => 0);
  for (const scope of [...gone, ...kept]) expect(await keptBy(scope)).toEqual(one);

  // A table added later with a customer's rows has to be erased too.
  const { rows: tables } = await owner.query<TableRow>(
    `SELECT table_name AS name FROM information_schema.columns
      WHERE table_schema = 'services_reminders' AND column_name = 'tenant_id' ORDER BY 1`,
  );
  expect(tables.map((table) => table.name)).toEqual([...tenantTables].sort());

  // With the platform or the customer missing, the function reaches nothing, whoever calls it.
  const runtime = new pg.Client({ connectionString: environment.connectionUrl("reminders") });
  await runtime.connect();
  try
  {
    for (const [name, value] of [["app.platform_id", platformId], ["app.tenant_id", first.tenantId]])
    {
      await runtime.query("BEGIN");
      await runtime.query("SELECT set_config($1, $2, true)", [name, value]);
      await runtime.query("SELECT reminder_erase_tenant()");
      await runtime.query("COMMIT");
    }
  }
  finally
  {
    await runtime.end();
  }
  for (const scope of [...gone, ...kept]) expect(await keptBy(scope)).toEqual(one);

  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp/platform", url), {
      requestInit: {
        headers: {
          authorization: "Bearer access-of-app",
          "x-jarvix-platform": platformId,
          "x-jarvix-tenant": first.tenantId,
        },
      },
    }),
  );
  try
  {
    for (const time of ["first", "second"])
    {
      const erased = await client.callTool({ name: "erase_tenant", arguments: {} });
      expect(erased.structuredContent, time).toEqual({ erased: true });
      for (const scope of gone) expect(await keptBy(scope), time).toEqual(none);
      for (const scope of kept) expect(await keptBy(scope), time).toEqual(one);
    }
  }
  finally
  {
    await client.close();
  }
});
