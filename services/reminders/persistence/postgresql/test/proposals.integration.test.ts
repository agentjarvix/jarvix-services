import { AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  type ReminderEvent,
  ReminderEventSchema,
  type ReminderProposedEventSchema,
} from "../../../src/application/notices/reminder-events.ts";
import type { ReminderNoticeSender } from "../../../src/application/notices/reminder-notice-delivery.ts";
import { sweepDueReminders } from "../../../src/application/notices/reminder-sweep.ts";
import { remindersMcpHttpServer } from "../../../src/infrastructure/mcp/reminders-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlReminders } from "../../../src/infrastructure/postgresql/reminder/postgresql-reminders.ts";
import { PostgreSqlRoutines } from "../../../src/infrastructure/postgresql/routine/postgresql-routines.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** A task heard in a Group, from its proposal to the yes, the no or the silence, on the real store. */
const defaultZone = "America/Sao_Paulo";
const platformId = `app-${randomUUID()}`;
const ana = "person-ana";
const bia = "person-bia";
const team = "group-team";
const otherTeam = "group-other";

const ReminderSchema = z.looseObject({
  id: z.uuid(),
  title: z.string(),
  dueDate: z.string().optional(),
  proposal: z.string().optional(),
});
const SavedSchema = z.object({
  saved: z.boolean(),
  notified: z.boolean().optional(),
  reminder: ReminderSchema.optional(),
  refused: z.string().optional(),
});
const FoundSchema = z.object({ reminders: z.array(ReminderSchema) });
const AskedSchema = z.object({
  proposals: z.array(z.looseObject({ reminderId: z.uuid(), title: z.string() })),
  refused: z.string().optional(),
});
const AcceptedSchema = z.object({
  accepted: z.array(ReminderSchema),
  notWaiting: z.array(z.string()),
  refused: z.string().optional(),
});
const DiscardedSchema = z.object({ discarded: z.array(z.string()), refused: z.string().optional() });
const CompletedSchema = z.object({ completed: z.boolean(), refused: z.string().optional() });
const ErasedSchema = z.object({ erased: z.boolean() });
const ItemsSchema = z.object({
  items: z.array(z.object({ id: z.uuid(), title: z.string(), asked: z.boolean().optional() })),
});

type Headers = Readonly<Record<string, string>>;
type Proposed = z.infer<typeof ReminderProposedEventSchema>["payload"];

interface CountRow
{
  readonly count: number;
}

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
let reminders: PostgreSqlReminders;
let owner: pg.Pool;
let url: URL;
let close: () => Promise<void>;
let agent: string;
/**
 * Friday, 2100-01-01, 09:00 in São Paulo. The database stamps a notice with its own clock, so this day has to be ahead of
 * it.
 */
const friday = "2100-01-01T12:00:00.000Z";
let clock = new Date(friday);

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
  reminders = new PostgreSqlReminders(database);
  const server = remindersMcpHttpServer({
    verify,
    trustedClients: new Set(),
    log: () => undefined,
    reminders,
    routines: new PostgreSqlRoutines(database),
    maximumActiveRoutines: 10,
    now: () => clock,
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

beforeEach(() =>
{
  agent = `tenant-${randomUUID()}`;
  clock = new Date(friday);
});

/** A Group's conversation, with a member speaking. */
function inGroup(personId: string, groupId = team): Headers
{
  return {
    "x-jarvix-person": personId,
    "x-jarvix-group": groupId,
    "x-jarvix-group-members": [ana, bia].join(","),
  };
}

const alone = (personId: string): Headers => ({
  "x-jarvix-person": personId,
  "x-jarvix-person-groups": team,
});

/** The platform's own call about a Group, which names no person. */
const aboutGroup = (groupId = team): Headers => ({ "x-jarvix-group": groupId });

async function connected<Result>(
  headers: Headers,
  surface: "MODEL" | "PLATFORM",
  use: (client: Client) => Promise<Result>,
): Promise<Result>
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
          ...headers,
        },
      },
    }),
  );
  try
  {
    return await use(client);
  }
  finally
  {
    await client.close();
  }
}

const tool = <Schema extends z.ZodType>(
  headers: Headers,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
  surface: "MODEL" | "PLATFORM" = "MODEL",
): Promise<z.infer<Schema>> =>
  connected(
    headers,
    surface,
    async (client) => schema.parse((await client.callTool({ name, arguments: input })).structuredContent),
  );

/** What a resource of the capture run lists in the Group. */
const itemsOf = (uri: string): Promise<z.infer<typeof ItemsSchema>["items"]> =>
  connected(inGroup(ana), "MODEL", async (client) =>
  {
    const [first] = (await client.readResource({ uri })).contents;
    if (first === undefined || !("text" in first)) throw new Error("The resource has no text");
    return ItemsSchema.parse(JSON.parse(first.text)).items;
  });

/** A task heard on Friday for Bia to do on Monday, with an alert on its day. */
const contract = {
  newListName: "Tarefas",
  title: "Enviar o contrato",
  assigneeId: bia,
  dueDate: "2100-01-04",
  dueTime: "09:00",
  alerts: [{ kind: "AT", at: "2100-01-04T09:00", insistUntilConfirmed: false }],
};

async function proposed(input: Record<string, unknown> = {}, headers = inGroup(ana)): Promise<string>
{
  const saved = await tool(headers, "propose_reminder", { ...contract, ...input }, SavedSchema);
  expect(saved.refused).toBeUndefined();
  expect(saved.reminder?.proposal).toBe("WAITING");
  expect(saved.notified).toBeUndefined();
  return saved.reminder?.id ?? "";
}

const ask = (askedAt: string, headers = aboutGroup()) =>
  tool(headers, "ask_proposals", { askedAt }, AskedSchema, "PLATFORM");

const titles = async (status: string, headers = inGroup(ana)): Promise<readonly string[]> =>
  (await tool(headers, "find_reminders", { status }, FoundSchema)).reminders.map((item) => item.title).sort();

/** What the platform of this test's agent is sent by one sweep at that moment. */
async function sweptAt(at: string): Promise<readonly ReminderEvent[]>
{
  clock = new Date(at);
  const sent: ReminderEvent[] = [];
  const sender: ReminderNoticeSender = (notice) =>
  {
    const event = ReminderEventSchema.parse(JSON.parse(notice.body));
    if (event.externalAgentId === agent) sent.push(event);
    return Promise.resolve({ delivery: { failure: null, status: 200 }, retryAt: null });
  };
  const failures: unknown[] = [];
  await sweepDueReminders(
    reminders,
    () => sender,
    clock,
    50,
    defaultZone,
    (_scope, error) => failures.push(error),
    () => undefined,
  );
  expect(failures).toEqual([]);
  return sent;
}

const proposedIn = (events: readonly ReminderEvent[]): readonly Proposed[] =>
  events.flatMap((event) => event.event === "reminder.proposed" ? [event.payload] : []);

/** A moment some minutes after Friday's 09:00. */
const later = (minutes: number): string => new Date(Date.parse(friday) + minutes * 60 * 1000).toISOString();

/** The proposals a agent still has, in the table. */
async function kept(): Promise<number>
{
  const { rows } = await owner.query<CountRow>(
    "SELECT count(*)::integer AS count FROM services_reminders.reminder WHERE agent_id = $1 AND proposed_at IS NOT NULL",
    [agent],
  );
  return rows[0]?.count ?? 0;
}

it("tells the platform of each new proposal once, and nobody else: no alert, no assignment, in no list", async () =>
{
  const id = await proposed();
  // Said again, it is changed, and there is nothing new to tell.
  await tool(
    inGroup(bia),
    "propose_reminder",
    { reminderId: id, title: "Enviar o contrato assinado" },
    SavedSchema,
  );
  const events = await sweptAt(later(1));
  expect(events.map((event) => event.event)).toEqual(["reminder.proposed"]);
  expect(proposedIn(events)).toEqual([
    { reminderId: id, groupId: team, idempotencyKey: `reminder-proposed:${id}` },
  ]);
  for (const status of ["OPEN", "COMPLETED", "ALL"]) expect(await titles(status)).toEqual([]);
  expect(await titles("PROPOSED")).toEqual(["Enviar o contrato assinado"]);
  expect(await titles("PROPOSED", inGroup(ana, otherTeam))).toEqual([]);
  expect(await itemsOf("reminders://open_items")).toEqual([]);
  expect(await itemsOf("reminders://proposed_items")).toEqual([
    { id, title: "Enviar o contrato assinado", asked: false },
  ]);
  expect(await kept()).toBe(1);
});

it("asks once about what was heard until the Group went quiet, the same again for the same notice, and leaves the rest for the next time", async () =>
{
  const first = await proposed();
  clock = new Date(later(2));
  const second = await proposed({ title: "Reservar a sala", assigneeId: null, notes: "Para dez pessoas" });
  await proposed({}, inGroup(ana, otherTeam));
  const quiet = later(12);
  clock = new Date(later(13));
  const third = await proposed({ title: "Comprar o bolo" });
  const asked = await ask(quiet);
  expect(asked.proposals).toEqual([
    {
      reminderId: first,
      title: "Enviar o contrato",
      list: "Tarefas",
      assigneeId: bia,
      dueDate: "2100-01-04",
      dueTime: "09:00",
    },
    {
      reminderId: second,
      title: "Reservar a sala",
      notes: "Para dez pessoas",
      list: "Tarefas",
      dueDate: "2100-01-04",
      dueTime: "09:00",
    },
  ]);
  expect(await ask(quiet)).toEqual(asked);
  expect((await ask(later(30))).proposals.map((item) => item.reminderId)).toEqual([third]);
  expect((await ask(later(60))).proposals).toEqual([]);
  // Two at the same moment with another notice take each proposal once.
  await proposed({ title: "Ligar para o buffet" });
  const both = await Promise.all([ask(later(61)), ask(later(62))]);
  expect(both.flatMap((item) => item.proposals.map((proposal) => proposal.title))).toEqual([
    "Ligar para o buffet",
  ]);
});

it("notes what the Group said yes to, corrected first, with its alerts, and forgets what it said no to", async () =>
{
  const id = await proposed();
  const other = await proposed({ title: "Reservar a sala", assigneeId: null });
  await ask(later(12));
  const corrected = await tool(inGroup(bia), "save_reminder", {
    reminderId: id,
    dueDate: "2100-01-05",
    alerts: [{ kind: "AT", at: "2100-01-05T09:00", insistUntilConfirmed: false }],
  }, SavedSchema);
  expect(corrected).toMatchObject({ saved: true, reminder: { dueDate: "2100-01-05", proposal: "ASKED" } });
  expect(corrected.notified).toBeUndefined();
  const complete = await tool(inGroup(bia), "complete_reminder", { reminderId: id }, CompletedSchema);
  expect(complete.completed).toBe(false);
  expect(complete.refused).toContain("accept_proposals");
  const gone = randomUUID();
  const accepted = await tool(
    inGroup(bia),
    "accept_proposals",
    { reminderIds: [id, gone] },
    AcceptedSchema,
  );
  expect(accepted.accepted).toMatchObject([{ id, title: "Enviar o contrato", dueDate: "2100-01-05" }]);
  expect(accepted.accepted[0]?.proposal).toBeUndefined();
  expect(accepted.notWaiting).toEqual([gone]);
  expect(
    (await tool(inGroup(ana), "accept_proposals", { reminderIds: [id] }, AcceptedSchema)).notWaiting,
  ).toEqual([id]);
  expect(
    await tool(inGroup(ana), "discard_proposals", { reminderIds: [other, id] }, DiscardedSchema),
  ).toEqual({ discarded: [other] });
  expect(await titles("PROPOSED")).toEqual([]);
  expect(await titles("OPEN")).toEqual(["Enviar o contrato"]);
  // Past every cleanup, what was accepted is there, and its one alert goes to the Group on its corrected day.
  const early = await sweptAt("2100-01-04T12:01:00Z");
  expect(early.filter((event) => event.event !== "reminder.proposed")).toEqual([]);
  const due = await sweptAt("2100-01-05T12:01:00Z");
  expect(due).toMatchObject([{
    event: "reminder.due",
    payload: { reminderId: id, recipientId: null, groupId: team },
  }]);
  expect(await titles("OPEN")).toEqual(["Enviar o contrato"]);
});

it("deletes a proposal 24 hours after the question, and one never asked about 48 hours after it was heard, and nothing else", async () =>
{
  await proposed({ title: "Perguntada" });
  await ask(later(20));
  clock = new Date(later(21));
  await proposed({ title: "Nunca perguntada" });
  await tool(
    inGroup(ana),
    "save_reminder",
    { newListName: "Mercado", title: "Café", dueDate: "2100-06-01" },
    SavedSchema,
  );
  const day = 24 * 60;
  await sweptAt(later(20 + day - 1));
  expect(await titles("PROPOSED")).toEqual(["Nunca perguntada", "Perguntada"]);
  await sweptAt(later(20 + day));
  expect(await titles("PROPOSED")).toEqual(["Nunca perguntada"]);
  await sweptAt(later(21 + 2 * day - 1));
  expect(await titles("PROPOSED")).toEqual(["Nunca perguntada"]);
  await sweptAt(later(21 + 2 * day));
  expect(await titles("PROPOSED")).toEqual([]);
  expect(await titles("OPEN")).toEqual(["Café"]);
});

it("lets the platform give up on what it could not ask, only in the Group it names", async () =>
{
  const first = await proposed();
  await ask(later(5));
  const second = await proposed({ title: "Reservar a sala" });
  const elsewhere = await proposed({}, inGroup(ana, otherTeam));
  const discard = (reminderIds: readonly string[] | null) =>
    tool(aboutGroup(), "discard_proposals", { reminderIds }, DiscardedSchema, "PLATFORM");
  // With null, those not asked about yet: the ones asked wait for their answer.
  expect(await discard(null)).toEqual({ discarded: [second] });
  expect(await discard([first, elsewhere])).toEqual({ discarded: [first] });
  expect(await discard([first])).toEqual({ discarded: [] });
  expect(await titles("PROPOSED", inGroup(ana, otherTeam))).toEqual(["Enviar o contrato"]);
  const refused = { "x-jarvix-person": ana };
  expect((await ask(later(9), refused)).refused).toBeDefined();
  expect(
    (await tool(refused, "discard_proposals", { reminderIds: null }, DiscardedSchema, "PLATFORM")).refused,
  ).toBeDefined();
});

it("proposes only in a Group, on its lists, and never turns a noted Reminder back into a proposal", async () =>
{
  const inPrivate = await tool(alone(ana), "propose_reminder", contract, SavedSchema);
  expect(inPrivate).toMatchObject({ saved: false });
  expect(inPrivate.refused).toContain("group");
  const noted = await tool(
    inGroup(ana),
    "save_reminder",
    { newListName: "Mercado", title: "Café" },
    SavedSchema,
  );
  const again = await tool(
    inGroup(ana),
    "propose_reminder",
    { reminderId: noted.reminder?.id, title: "Café em grão" },
    SavedSchema,
  );
  expect(again).toMatchObject({ saved: false });
  const id = await proposed();
  // A subtask would be deleted with a proposal that nobody answers.
  expect(
    await tool(
      inGroup(ana),
      "save_reminder",
      { newListName: "Tarefas", title: "Assinar", parentId: id },
      SavedSchema,
    ),
  ).toMatchObject({ saved: false });
  expect(
    await tool(inGroup(ana, otherTeam), "accept_proposals", { reminderIds: [id] }, AcceptedSchema),
  ).toEqual({ accepted: [], notWaiting: [id] });
  expect(
    await tool(inGroup(ana, otherTeam), "discard_proposals", { reminderIds: [id] }, DiscardedSchema),
  ).toEqual({ discarded: [] });
  expect(await titles("PROPOSED")).toEqual(["Enviar o contrato"]);
});

it("leaves the proposals out of a daily summary, and waits for nobody's talk", async () =>
{
  await tool(alone(bia), "save_reminder", {
    newListName: "Resumo",
    title: "Resumo do dia",
    dueDate: "2100-01-02",
    alerts: [{ kind: "AT", at: "2100-01-02T07:00", insistUntilConfirmed: false }],
    recurrence: { frequency: "DAILY", interval: 1 },
    dailySummary: true,
  }, SavedSchema);
  const id = await proposed({
    dueDate: "2100-01-02",
    alerts: [{ kind: "WHEN_TALKING", targetPersonId: ana, targetName: "Ana" }],
  });
  const waiting = async (): Promise<number> =>
    (await owner.query<CountRow>(
      "SELECT count(*)::integer AS count FROM services_reminders.reminder_talk_alert WHERE reminder_id = $1",
      [id],
    )).rows[0]?.count ?? 0;
  expect(await waiting()).toBe(0);
  const events = await sweptAt("2100-01-02T10:00:00Z");
  const summary = events.find((event) => event.event === "reminder.daily_summary_due");
  if (summary?.event !== "reminder.daily_summary_due") throw new Error("There is no daily summary");
  expect(summary.payload.reminders).toEqual([]);
  await ask(later(12));
  await tool(inGroup(ana), "accept_proposals", { reminderIds: [id] }, AcceptedSchema);
  expect(await waiting()).toBeGreaterThan(0);
});

it("erases a Group's proposals and what was still to be told of them", async () =>
{
  await proposed();
  await tool(
    aboutGroup(),
    "erase_group",
    { groupId: team },
    ErasedSchema,
    "PLATFORM",
  );
  expect(await kept()).toBe(0);
  expect(await sweptAt(later(1))).toEqual([]);
});
