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
  type RoutineChangedEventSchema,
  type RoutineDueEventSchema,
} from "../../../src/application/notices/reminder-events.ts";
import type { ReminderNoticeSender } from "../../../src/application/notices/reminder-notice-delivery.ts";
import { sweepDueReminders } from "../../../src/application/notices/reminder-sweep.ts";
import { remindersMcpHttpServer } from "../../../src/infrastructure/mcp/reminders-mcp-server.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlReminders } from "../../../src/infrastructure/postgresql/reminder/postgresql-reminders.ts";
import { PostgreSqlRoutines } from "../../../src/infrastructure/postgresql/routine/postgresql-routines.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

/** Routines from the tool a person's words reach to the notice the platform gets, on the real store. */
const defaultZone = "America/Sao_Paulo";
const platformId = `app-${randomUUID()}`;
const ana = "person-ana";
const bia = "person-bia";
const team = "group-team";
const maximumActiveRoutines = 3;

const RoutineSchema = z.looseObject({
  id: z.uuid(),
  state: z.string(),
  owner: z.string(),
  nextRunAt: z.string().optional(),
  createdById: z.string().optional(),
  pausedBecause: z.string().optional(),
  lastOutcome: z.string().optional(),
  running: z.boolean(),
  resultsInPrivate: z.boolean(),
});
const SavedSchema = z.object({
  saved: z.boolean(),
  routine: RoutineSchema.optional(),
  refused: z.string().optional(),
});
const FoundSchema = z.object({ routines: z.array(RoutineSchema) });
const PausedSchema = z.object({ paused: z.boolean(), refused: z.string().optional() });
const StartedSchema = z.object({ started: z.boolean(), refused: z.string().optional() });
const DeletedSchema = z.object({ deleted: z.boolean(), refused: z.string().optional() });
const RecordedSchema = z.object({
  recorded: z.boolean(),
  outcome: z.string().nullable(),
  paused: z.boolean(),
  runsAgain: z.boolean(),
  firstRun: z.boolean(),
  name: z.string().nullable(),
  recipientId: z.string().nullable(),
  groupId: z.string().nullable(),
});
const ErasedSchema = z.object({ erased: z.boolean() });

type RoutineDue = z.infer<typeof RoutineDueEventSchema>["payload"];
type RoutineChanged = z.infer<typeof RoutineChangedEventSchema>["payload"];
type Headers = Readonly<Record<string, string>>;

/** Every Monday at 14:00, as a group asked for. */
const monday = {
  name: "Editais novos",
  instructions: "Pesquisa editais novos de cultura",
  time: "14:00",
  recurrence: { frequency: "WEEKLY", interval: 1, weekdays: [1] },
};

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
const friday = new Date("2100-01-01T12:00:00Z");
let clock = friday;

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
    maximumActiveRoutines,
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
  clock = friday;
});

/** A person's own conversation, with the groups they are in. */
function alone(personId: string, groups: readonly string[] = []): Headers
{
  return {
    "x-jarvix-person": personId,
    ...(groups.length === 0 ? {} : { "x-jarvix-person-groups": groups.join(",") }),
  };
}

/** The Group's conversation, with a member speaking. */
function inTeam(personId: string, members: readonly string[] = [ana, bia]): Headers
{
  return {
    "x-jarvix-person": personId,
    "x-jarvix-group": team,
    "x-jarvix-group-members": members.join(","),
  };
}

async function tool<Schema extends z.ZodType>(
  headers: Headers,
  name: string,
  input: Record<string, unknown>,
  schema: Schema,
): Promise<z.infer<Schema>>
{
  const platform = name === "record_routine_run" || name.startsWith("erase_");
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(platform ? new URL("/mcp/platform", url) : url, {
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
    return schema.parse((await client.callTool({ name, arguments: input })).structuredContent);
  }
  finally
  {
    await client.close();
  }
}

async function created(headers: Headers, input: Record<string, unknown> = {}): Promise<string>
{
  const saved = await tool(headers, "save_routine", { ...monday, ...input }, SavedSchema);
  expect(saved.refused).toBeUndefined();
  return saved.routine?.id ?? "";
}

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

function dueIn(events: readonly ReminderEvent[]): readonly RoutineDue[]
{
  return events.flatMap((event) => event.event === "routine.due" ? [event.payload] : []);
}

function changedIn(events: readonly ReminderEvent[]): readonly RoutineChanged[]
{
  return events.flatMap((event) => event.event === "routine.changed" ? [event.payload] : []);
}

function record(
  run: RoutineDue | undefined,
  outcome: string,
  keepForNextTime: string | null = null,
  hasReport = outcome === "CHANGED",
)
{
  return tool(
    alone(ana),
    "record_routine_run",
    { routineId: run?.routineId, runId: run?.runId, outcome, hasReport, keepForNextTime },
    RecordedSchema,
  );
}

async function only(headers: Headers): Promise<z.infer<typeof RoutineSchema> | undefined>
{
  return (await tool(headers, "find_routines", {}, FoundSchema)).routines[0];
}

it("runs a person's routine at its time, once, with what the last run kept", async () =>
{
  const saved = await tool(alone(ana), "save_routine", monday, SavedSchema);
  expect(saved.routine).toMatchObject({ state: "ACTIVE", owner: "personal", nextRunAt: "2100-01-04T14:00" });
  expect(await sweptAt("2100-01-04T16:59:00Z")).toEqual([]);
  const [first, ...more] = dueIn(await sweptAt("2100-01-04T17:00:10Z"));
  expect(more).toEqual([]);
  expect(first).toMatchObject({
    name: "Editais novos",
    instructions: "Pesquisa editais novos de cultura",
    createdById: ana,
    recipientId: ana,
    groupId: null,
    dueAt: "2100-01-04T17:00:00Z",
    deadline: "2100-01-04T19:00:10Z",
    lastResult: null,
    lastRunAt: null,
  });
  expect(await only(alone(ana))).toMatchObject({ running: true, nextRunAt: "2100-01-11T14:00" });
  expect(await sweptAt("2100-01-04T17:01:00Z")).toEqual([]);
  expect(await record(first, "CHANGED", "Edital 12, até 30/01")).toMatchObject({
    recorded: true,
    paused: false,
    runsAgain: true,
  });
  // Told again, the same run changes nothing.
  expect(await record(first, "FAILED")).toMatchObject({ recorded: false, paused: false, runsAgain: false });
  const [second] = dueIn(await sweptAt("2100-01-11T17:00:00Z"));
  expect(second).toMatchObject({ lastResult: "Edital 12, até 30/01", lastRunAt: "2100-01-04T17:01:00Z" });
  // Nothing new and nothing to keep leaves what was kept.
  await record(second, "UNCHANGED");
  expect(dueIn(await sweptAt("2100-01-18T17:00:00Z"))[0]?.lastResult).toBe("Edital 12, até 30/01");
});

it("sends a Group's results to the Group, and in private only when who created it asks", async () =>
{
  const id = await created(inTeam(ana));
  expect(dueIn(await sweptAt("2100-01-04T17:00:00Z"))[0]).toMatchObject({
    createdById: ana,
    recipientId: null,
    groupId: team,
  });
  const refused = await tool(
    inTeam(bia),
    "save_routine",
    { routineId: id, resultsInPrivate: true },
    SavedSchema,
  );
  expect(refused.saved).toBe(false);
  expect(refused.refused).toContain("Only who created it");
  const moved = await tool(
    inTeam(ana),
    "save_routine",
    { routineId: id, resultsInPrivate: true },
    SavedSchema,
  );
  expect(moved.routine?.resultsInPrivate).toBe(true);
});

it("does not take to the Group what was kept from results sent in private", async () =>
{
  const id = await created(inTeam(ana), { resultsInPrivate: true });
  const [first] = dueIn(await sweptAt("2100-01-04T17:00:00Z"));
  expect(first).toMatchObject({ recipientId: ana, groupId: team });
  await record(first, "CHANGED", "Só para a Ana");
  await tool(inTeam(bia), "save_routine", { routineId: id, resultsInPrivate: false }, SavedSchema);
  expect(dueIn(await sweptAt("2100-01-11T17:00:00Z"))[0]).toMatchObject({
    recipientId: null,
    lastResult: null,
  });
});

it("lets any member control a Group's routine and tells the Group who did it from elsewhere; a person's is only theirs", async () =>
{
  const id = await created(inTeam(ana));
  await tool(inTeam(bia), "pause_routine", { routineId: id }, PausedSchema);
  // Done in the Group's own conversation, where everyone saw it.
  expect(await sweptAt("2100-01-01T12:01:00Z")).toEqual([]);
  await tool(alone(bia, [team]), "resume_routine", { routineId: id }, SavedSchema);
  await tool(alone(bia, [team]), "delete_routine", { routineId: id }, DeletedSchema);
  expect(
    changedIn(await sweptAt("2100-01-01T12:02:00Z")).map((item) => [item.action, item.byId, item.groupId]),
  )
    .toEqual([["RESUMED", bia, team], ["DELETED", bia, team]]);
  const personal = await created(alone(ana));
  for (const headers of [alone(bia, [team]), inTeam(bia), inTeam(ana)])
  {
    expect((await tool(headers, "pause_routine", { routineId: personal }, PausedSchema)).paused).toBe(false);
    expect((await tool(headers, "find_routines", {}, FoundSchema)).routines).toEqual([]);
  }
});

it("refuses one more than the maximum, apart for the person and the Group, and counts only the active ones", async () =>
{
  const ids: string[] = [];
  for (let count = 0; count < maximumActiveRoutines; count += 1) ids.push(await created(alone(ana)));
  const refused = await tool(alone(ana), "save_routine", monday, SavedSchema);
  expect(refused.saved).toBe(false);
  expect(refused.refused).toContain("already 3 active routines");
  await created(inTeam(ana));
  await created(alone(bia));
  // At the maximum, one that is already active can still be changed.
  expect((await tool(alone(ana), "save_routine", { routineId: ids[0], time: "15:00" }, SavedSchema)).routine)
    .toMatchObject({ nextRunAt: "2100-01-04T15:00" });
  await tool(alone(ana), "pause_routine", { routineId: ids[0] }, PausedSchema);
  await created(alone(ana));
  expect((await tool(alone(ana), "resume_routine", { routineId: ids[0] }, SavedSchema)).saved).toBe(false);
});

it("never passes the maximum with saves at the same time", async () =>
{
  const saves = await Promise.all(
    Array.from({ length: 6 }, () => tool(alone(ana), "save_routine", monday, SavedSchema)),
  );
  expect(saves.filter((item) => item.saved)).toHaveLength(maximumActiveRoutines);
});

it("pauses after three failures in a row, tells it once, and starts counting again when resumed", async () =>
{
  const id = await created(alone(ana));
  const days = ["04", "11", "18", "25"];
  const outcomes = ["FAILED", "CHANGED", "FAILED", "FAILED"];
  for (const [index, day] of days.entries())
  {
    const [run] = dueIn(await sweptAt(`2100-01-${day}T17:00:00Z`));
    expect(await record(run, outcomes[index] ?? "")).toMatchObject({
      recorded: true,
      paused: false,
      runsAgain: true,
    });
  }
  const [last] = dueIn(await sweptAt("2100-02-01T17:00:00Z"));
  expect(await record(last, "FAILED")).toMatchObject({ recorded: true, paused: true, runsAgain: false });
  expect(await sweptAt("2100-02-01T17:01:00Z")).toMatchObject([{
    event: "routine.changed",
    payload: {
      action: "PAUSED",
      pauseReason: "FAILURES",
      runsAgain: null,
      byId: null,
      recipientId: ana,
      groupId: null,
    },
  }]);
  expect(await sweptAt("2100-02-08T17:00:00Z")).toEqual([]);
  await tool(alone(ana), "resume_routine", { routineId: id }, SavedSchema);
  const [again] = dueIn(await sweptAt("2100-02-15T17:00:00Z"));
  expect(await record(again, "FAILED")).toMatchObject({ recorded: true, paused: false, runsAgain: true });
});

it("skips a run due while another is going on, and gives up one nobody answers for", async () =>
{
  await created(alone(ana), { recurrence: { frequency: "DAILY", interval: 1 } });
  const id = (await only(alone(ana)))?.id;
  clock = new Date("2100-01-01T16:30:00Z");
  expect((await tool(alone(ana), "run_routine_now", { routineId: id }, StartedSchema)).started).toBe(true);
  expect((await tool(alone(ana), "run_routine_now", { routineId: id }, StartedSchema)).refused).toContain(
    "already going on",
  );
  const [asked, ...others] = dueIn(await sweptAt("2100-01-01T17:00:00Z"));
  expect(others).toEqual([]);
  expect(await only(alone(ana))).toMatchObject({ running: true, nextRunAt: "2100-01-02T14:00" });
  expect(changedIn(await sweptAt("2100-01-01T19:31:00Z"))).toMatchObject([{
    action: "RUN_FAILED",
    runsAgain: true,
    byId: null,
    recipientId: ana,
  }]);
  expect(await record(asked, "CHANGED", "tarde demais")).toMatchObject({
    recorded: false,
    paused: false,
    runsAgain: false,
  });
  expect(await only(alone(ana))).toMatchObject({ running: false, lastOutcome: "FAILED", state: "ACTIVE" });
});

it("records a first run with nothing to tell as a failure, and a later one as unchanged", async () =>
{
  await created(alone(ana));
  const [first] = dueIn(await sweptAt("2100-01-04T17:00:00Z"));
  expect(await record(first, "UNCHANGED")).toEqual({
    recorded: true,
    outcome: "FAILED",
    paused: false,
    runsAgain: true,
    firstRun: true,
    name: "Editais novos",
    recipientId: ana,
    groupId: null,
  });
  // Still a first one: the run before it told nothing.
  const [second] = dueIn(await sweptAt("2100-01-11T17:00:00Z"));
  expect(await record(second, "CHANGED")).toMatchObject({ outcome: "CHANGED", firstRun: true });
  const [third] = dueIn(await sweptAt("2100-01-18T17:00:00Z"));
  expect(await record(third, "UNCHANGED")).toMatchObject({ outcome: "UNCHANGED", firstRun: false });
});

it("answers where a result goes as the routine is when its run ends, and starts anew in the Group", async () =>
{
  const id = await created(inTeam(ana), { resultsInPrivate: true });
  const [before] = dueIn(await sweptAt("2100-01-04T17:00:00Z"));
  expect(await record(before, "CHANGED", "Edital 12")).toMatchObject({ recipientId: ana, groupId: team });
  const [moved] = dueIn(await sweptAt("2100-01-11T17:00:00Z"));
  await tool(inTeam(ana), "save_routine", { routineId: id, resultsInPrivate: false }, SavedSchema);
  expect(await record(moved, "UNCHANGED")).toMatchObject({
    outcome: "FAILED",
    firstRun: true,
    recipientId: null,
    groupId: team,
  });
});

it("tells that a run asked by hand of a paused routine failed, with no next one, whoever finds it out", async () =>
{
  const id = await created(alone(ana));
  await tool(alone(ana), "pause_routine", { routineId: id }, PausedSchema);
  await sweptAt("2100-01-01T12:01:00Z");
  // More failures than the three that pause an active one: there is nothing to pause, so each is told as a failure.
  for (const hour of ["13", "14", "15"])
  {
    clock = new Date(`2100-01-01T${hour}:00:00Z`);
    expect((await tool(alone(ana), "run_routine_now", { routineId: id }, StartedSchema)).started).toBe(true);
    const [run] = dueIn(await sweptAt(`2100-01-01T${hour}:01:00Z`));
    expect(await record(run, "FAILED")).toMatchObject({ recorded: true, paused: false, runsAgain: false });
  }
  clock = new Date("2100-01-01T16:00:00Z");
  await tool(alone(ana), "run_routine_now", { routineId: id }, StartedSchema);
  await sweptAt("2100-01-01T16:01:00Z");
  expect(changedIn(await sweptAt("2100-01-01T19:01:00Z"))).toMatchObject([{
    action: "RUN_FAILED",
    runsAgain: false,
    recipientId: ana,
  }]);
});

it("opens one run when two sweeps pass at once, and one for several missed while nothing swept", async () =>
{
  await created(alone(ana), { recurrence: { frequency: "DAILY", interval: 1 } });
  const both = await Promise.all([sweptAt("2100-01-06T18:00:00Z"), sweptAt("2100-01-06T18:00:00Z")]);
  expect(both.flatMap(dueIn)).toHaveLength(1);
  expect((await only(alone(ana)))?.nextRunAt).toBe("2100-01-07T14:00");
});

it("pauses a Group's routine when who created it leaves, and runs for whoever resumes it", async () =>
{
  const id = await created(inTeam(ana));
  await tool(inTeam(bia, [bia]), "find_routines", {}, FoundSchema);
  expect(await only(inTeam(bia, [bia]))).toMatchObject({ state: "PAUSED", pausedBecause: "CREATOR_LEFT" });
  expect((await tool(inTeam(bia, [bia]), "run_routine_now", { routineId: id }, StartedSchema)).refused)
    .toContain("left the Group");
  // It was paused at the database's own time, so the sweep looks well after it.
  expect(changedIn(await sweptAt("2100-01-04T17:00:00Z"))).toMatchObject([
    { action: "PAUSED", pauseReason: "CREATOR_LEFT", recipientId: null, groupId: team },
  ]);
  const resumed = await tool(inTeam(bia, [bia]), "resume_routine", { routineId: id }, SavedSchema);
  expect(resumed.routine).toMatchObject({ createdById: bia, state: "ACTIVE" });
});

it.each([
  { place: "in private", resultsInPrivate: true, kept: null },
  { place: "to the Group", resultsInPrivate: false, kept: "Edital 12" },
])(
  "keeps for a new creator only what the Group saw: results sent $place",
  async ({ resultsInPrivate, kept }) =>
  {
    const id = await created(inTeam(ana), { resultsInPrivate });
    const [first] = dueIn(await sweptAt("2100-01-04T17:00:00Z"));
    await record(first, "CHANGED", "Edital 12");
    const afterAna = inTeam(bia, [bia]);
    expect(await only(afterAna)).toMatchObject({ pausedBecause: "CREATOR_LEFT", resultsInPrivate });
    const resumed = await tool(afterAna, "resume_routine", { routineId: id }, SavedSchema);
    expect(resumed.routine).toMatchObject({ createdById: bia, resultsInPrivate: false });
    expect(dueIn(await sweptAt("2100-01-11T17:00:00Z"))).toMatchObject([
      { createdById: bia, recipientId: null, groupId: team, lastResult: kept },
    ]);
  },
);

it("follows the zone of who created it, and comes back to the 31st after a shorter month", async () =>
{
  await created(alone(ana), { startsOn: "2100-01-31", recurrence: { frequency: "MONTHLY", interval: 1 } });
  expect((await only(alone(ana)))?.nextRunAt).toBe("2100-01-31T14:00");
  await sweptAt("2100-01-31T17:00:00Z");
  expect((await only(alone(ana)))?.nextRunAt).toBe("2100-02-28T14:00");
  await sweptAt("2100-02-28T17:00:00Z");
  expect((await only(alone(ana)))?.nextRunAt).toBe("2100-03-31T14:00");
  await only({ ...alone(ana), "x-jarvix-time-zone": "Europe/Lisbon" });
  await sweptAt("2100-03-31T13:00:00Z");
  expect((await only(alone(ana)))?.nextRunAt).toBe("2100-04-30T14:00");
});

it("ends with its last day, and refuses one that would never run", async () =>
{
  const until = (day: string) => ({ recurrence: { frequency: "DAILY", interval: 1, until: day } });
  expect((await tool(alone(ana), "save_routine", { ...monday, ...until("2099-12-31") }, SavedSchema)).refused)
    .toContain("never run");
  await created(alone(ana), until("2100-01-01"));
  const [last] = dueIn(await sweptAt("2100-01-01T17:00:00Z"));
  expect((await only(alone(ana)))?.state).toBe("ENDED");
  expect(await record(last, "FAILED")).toMatchObject({ recorded: true, paused: false, runsAgain: false });
});

it("erases routines and what they kept with their person, Group and agent, and keeps agents apart", async () =>
{
  const count = async (): Promise<number> =>
    (await owner.query<CountRow>(
      "SELECT count(*)::integer AS count FROM services_reminders.routine WHERE agent_id = $1",
      [
        agent,
      ],
    )).rows[0]?.count ?? 0;
  await created(alone(ana));
  await created(inTeam(ana), { resultsInPrivate: true });
  const run = dueIn(await sweptAt("2100-01-04T17:00:00Z")).find((item) => item.groupId === team);
  await record(run, "CHANGED", "Só para a Ana");
  await tool({}, "erase_person", { personId: ana }, ErasedSchema);
  expect(await count()).toBe(1);
  expect(
    (await owner.query(
      "SELECT created_by_id, last_result, pause_reason, results_in_private FROM services_reminders.routine WHERE agent_id = $1",
      [agent],
    )).rows,
  ).toEqual([
    { created_by_id: null, last_result: null, pause_reason: "CREATOR_LEFT", results_in_private: null },
  ]);
  const own = agent;
  agent = `tenant-${randomUUID()}`;
  await created(alone(bia));
  expect((await tool(inTeam(bia), "find_routines", {}, FoundSchema)).routines).toEqual([]);
  await tool({}, "erase_agent", {}, ErasedSchema);
  expect(await count()).toBe(0);
  agent = own;
  expect(await count()).toBe(1);
  await tool({}, "erase_group", { groupId: team }, ErasedSchema);
  expect(await count()).toBe(0);
});
