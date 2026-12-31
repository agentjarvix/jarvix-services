import { CamelCasePlugin, Kysely, PostgresDialect, sql } from "kysely";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { WorkLimits, WorkRequestReference } from "../../../src/domain/entities/line/work-request.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { PostgreSqlLineBell } from "../../../src/infrastructure/postgresql/postgresql-line-bell.ts";
import { PostgreSqlWorkLine } from "../../../src/infrastructure/postgresql/postgresql-work-line.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

const limits: WorkLimits = { tenantMost: 10, timeLimitSeconds: 3600 };

let environment: DatabaseEnvironment;
let database: Kysely<DB>;
/** Sees every row and moves the times, which only the database gives. */
let owner: pg.Pool;
let line: PostgreSqlWorkLine;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  database = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: environment.connectionUrl("coding"), max: 20 }),
    }),
    plugins: [new CamelCasePlugin()],
  });
  owner = new pg.Pool({ connectionString: environment.connectionUrl("coding_owner"), max: 2 });
  line = new PostgreSqlWorkLine(database);
});

beforeEach(async () =>
{
  await owner.query("DELETE FROM coding_request");
  await owner.query("DELETE FROM coding_tenant_turn");
});

afterAll(async () =>
{
  await database.destroy();
  await owner.end();
  await environment.stop();
});

async function add(
  tenantId: string,
  personId: string,
  other: Partial<WorkLimits> = {},
  agentId = "helper",
): Promise<WorkRequestReference>
{
  const reference = { scope: { platformId: "app", tenantId, agentId }, id: randomUUID() };
  const added = await line.add({
    ...reference,
    personId,
    limits: { ...limits, ...other },
    longestWaitSeconds: 600,
  });
  expect(added).toMatchObject({ state: "WAITING", endReason: null, machineSeconds: null });
  return reference;
}

/** Puts the times of a request in the past, as if they had gone by. */
async function goBack({ id }: WorkRequestReference, column: string, seconds: number): Promise<void>
{
  await owner.query(
    `UPDATE coding_request SET ${column} = ${column} - make_interval(secs => $2) WHERE id = $1`,
    [id, seconds],
  );
}

async function taken(places: number): Promise<string | undefined>
{
  return (await line.takePlace(places))?.scope.tenantId;
}

it("serves the tenants in turns, however many requests one of them has", async () =>
{
  for (const person of ["1", "2", "3"]) await add("busy", person);
  await add("small", "1");
  await add("other", "1");
  expect([await taken(9), await taken(9), await taken(9), await taken(9), await taken(9), await taken(9)])
    .toEqual(["busy", "small", "other", "busy", "busy", undefined]);
});

it("keeps a tenant at its most waiting while another one goes in", async () =>
{
  await add("full", "1", { tenantMost: 1 });
  await add("full", "2", { tenantMost: 1 });
  const first = await line.takePlace(9);
  await add("next", "1");
  expect(await taken(9)).toBe("next");
  expect(await taken(9)).toBeUndefined();
  if (first === null) throw new Error("Nobody got the first place");
  await line.end(first, "DONE");
  expect(await taken(9)).toBe("full");
});

it("gives a person one place at a time, and another person of the tenant goes ahead", async () =>
{
  const first = await add("tenant", "ana");
  const second = await add("tenant", "ana");
  const third = await add("tenant", "bia");
  expect((await line.takePlace(9))?.id).toBe(first.id);
  expect((await line.takePlace(9))?.id).toBe(third.id);
  expect(await line.takePlace(9)).toBeNull();
  await line.end(first, "DONE");
  expect((await line.takePlace(9))?.id).toBe(second.id);
});

it("lets the same id under two agents of a tenant run at once, up to the most of the tenant", async () =>
{
  const most = { tenantMost: 2 };
  const first = await add("tenant", "ana", most);
  const again = await add("tenant", "ana", most);
  const namesake = await add("tenant", "ana", most, "seller");
  await add("tenant", "bia", most, "seller");
  expect((await line.takePlace(9))?.id).toBe(first.id);
  expect((await line.takePlace(9))?.id).toBe(namesake.id);
  expect(await line.takePlace(9)).toBeNull();
  await line.end(first, "DONE");
  expect((await line.takePlace(9))?.id).toBe(again.id);
});

it("never gives more places than there are, nor more than the most, when many pods ask at once", async () =>
{
  for (let person = 0; person < 12; person++)
  {
    await add("a", String(person), { tenantMost: 3 });
    await add("b", String(person), { tenantMost: 3 });
    await add("c", String(person), { tenantMost: 3 });
  }
  const places = await Promise.all(Array.from({ length: 20 }, () => line.takePlace(7)));
  const tenants = places.flatMap((place) => place === null ? [] : [place.scope.tenantId]);
  expect(tenants).toHaveLength(7);
  for (const tenant of ["a", "b", "c"])
  {
    expect(tenants.filter((name) => name === tenant).length).toBeLessThanOrEqual(3);
  }
});

it("counts a request that is asked for again once, with its first limits", async () =>
{
  const reference = await add("tenant", "ana");
  await line.takePlace(9);
  const again = await line.add({
    ...reference,
    personId: "ana",
    limits: { tenantMost: 99, timeLimitSeconds: 99 },
    longestWaitSeconds: 600,
  });
  expect(again).toMatchObject({ state: "RUNNING", limits });
});

it("counts the machine from its start to its end, rounded up, and never the time in the line", async () =>
{
  const reference = await add("tenant", "ana");
  await goBack(reference, "requested_at", 500);
  await line.takePlace(9);
  expect(await line.start(reference)).toBe(true);
  expect(await line.start(reference)).toBe(false);
  await goBack(reference, "started_at", 100);
  expect(await line.end(reference, "DONE")).toMatchObject({
    state: "DONE",
    endReason: "ENDED",
    machineSeconds: 101,
  });
  await delay(1100);
  expect(await line.end(reference, "DONE")).toMatchObject({ endReason: "ENDED", machineSeconds: 101 });
});

it("counts nothing for a computer that never started", async () =>
{
  const reference = await add("tenant", "ana");
  await line.takePlace(9);
  expect(await line.end(reference, "DONE")).toMatchObject({ endReason: "ENDED", machineSeconds: 0 });
});

it("tells a computer to stop at its time limit, and when its place is gone", async () =>
{
  const reference = await add("tenant", "ana", { timeLimitSeconds: 60 });
  expect(await line.signOfLife(reference)).toBe("STOP");
  await line.takePlace(9);
  expect(await line.signOfLife(reference)).toBe("GO_ON");
  await line.start(reference);
  expect(await line.signOfLife(reference)).toBe("GO_ON");
  await goBack(reference, "started_at", 60);
  expect(await line.signOfLife(reference)).toBe("STOP");
  await line.end(reference, "DONE");
  expect(await line.signOfLife(reference)).toBe("STOP");
});

it("ends a computer that died at its last sign of life, once, and frees its place", async () =>
{
  const dead = await add("tenant", "ana");
  await add("tenant", "bia");
  await line.takePlace(1);
  await line.start(dead);
  await goBack(dead, "started_at", 400);
  await goBack(dead, "seen_at", 100);
  expect(await line.takePlace(1)).toBeNull();
  expect(await line.endOverdue(200, 1)).toEqual([]);
  const ended = (await Promise.all([
    line.endOverdue(90, 900),
    line.endOverdue(90, 900),
    line.endOverdue(90, 900),
  ])).flat();
  expect(ended).toHaveLength(1);
  expect(ended[0]).toMatchObject({ id: dead.id, state: "DONE", endReason: "LOST" });
  expect(ended[0]?.machineSeconds).toBeGreaterThanOrEqual(300);
  expect(ended[0]?.machineSeconds).toBeLessThanOrEqual(301);
  expect((await line.takePlace(1))?.personId).toBe("bia");
});

it("gives a computer its own time to start, and counts nothing when it never does", async () =>
{
  const reference = await add("tenant", "ana");
  await line.takePlace(9);
  await goBack(reference, "seen_at", 100);
  expect(await line.endOverdue(90, 300)).toEqual([]);
  await goBack(reference, "seen_at", 300);
  expect(await line.endOverdue(90, 300)).toMatchObject([{
    id: reference.id,
    endReason: "LOST",
    machineSeconds: 0,
  }]);
});

it("ends a request that waited too long, which then never gets a place", async () =>
{
  const reference = await add("tenant", "ana");
  await goBack(reference, "waits_until", 600);
  expect(await line.takePlace(9)).toBeNull();
  expect(await line.endOverdue(90, 900)).toMatchObject([{
    id: reference.id,
    endReason: "WAITED_TOO_LONG",
    machineSeconds: 0,
  }]);
  expect(await line.read(reference)).toMatchObject({ state: "DONE" });
});

it("counts the most and the turn of a tenant over all of its agents", async () =>
{
  await add("tenant", "1", { tenantMost: 1 }, "helper");
  await add("tenant", "2", { tenantMost: 1 }, "seller");
  await add("other", "1", { tenantMost: 1 }, "helper");
  expect([await taken(9), await taken(9), await taken(9)]).toEqual(["tenant", "other", undefined]);
});

it("keeps two agents with the same id apart, each of its own tenant, also when one erases a person", async () =>
{
  const mine = await add("tenant", "ana");
  const theirs = await add("other", "ana");
  await line.takePlace(9);
  await line.takePlace(9);
  await line.start(theirs);
  expect(await line.read({ ...theirs, scope: mine.scope })).toBeNull();
  expect(await line.end({ ...theirs, scope: mine.scope }, "DONE")).toBeNull();
  expect(await line.endPerson(mine.scope, "ana")).toEqual([mine.id]);
  await line.forgetPerson(mine.scope, "ana");
  expect(await line.read(mine)).toMatchObject({ personId: null, state: "DONE" });
  expect(await line.read(theirs)).toMatchObject({ personId: "ana", state: "RUNNING" });
});

it("takes a person out of one agent, and not out of another one of the same tenant", async () =>
{
  const one = await add("tenant", "ana");
  const other = await add("tenant", "ana", {}, "seller");
  expect(await line.endPerson(one.scope, "ana")).toEqual([one.id]);
  await line.forgetPerson(one.scope, "ana");
  expect(await line.read(other)).toMatchObject({ personId: "ana", state: "WAITING" });
});

it("shows an agent nothing of another one", async () =>
{
  const { id } = await add("tenant", "ana");
  const own = { platformId: "app", tenantId: "tenant", agentId: "helper" };
  for (const other of [{ tenantId: "other" }, { platformId: "another" }, { agentId: "seller" }])
  {
    expect(await line.read({ scope: { ...own, ...other }, id })).toBeNull();
    expect(await line.end({ scope: { ...own, ...other }, id }, "DONE")).toBeNull();
  }
  expect((await sql`SELECT id FROM coding_request`.execute(database)).rows).toEqual([]);
  await expect(sql`SELECT * FROM coding_tenant_turn`.execute(database)).rejects.toThrow("permission denied");
});

it("rings when a request comes in and when a place is freed, and comes back alone when nothing happens", async () =>
{
  const failures: unknown[] = [];
  const bell = new PostgreSqlLineBell(
    environment.connectionUrl("coding"),
    (_message, error) => failures.push(error),
  );
  const { signal } = new AbortController();
  const elapsed = async (milliseconds: number): Promise<number> =>
  {
    const since = Date.now();
    await bell.wait(milliseconds, signal);
    return Date.now() - since;
  };
  try
  {
    // The first one comes back at once, because something may have changed before it listened.
    await bell.wait(30_000, signal);
    expect(await elapsed(300)).toBeGreaterThanOrEqual(290);
    const waiting = elapsed(30_000);
    const reference = await add("tenant", "ana");
    expect(await waiting).toBeLessThan(10_000);
    await line.takePlace(9);
    const freed = elapsed(30_000);
    await line.end(reference, "DONE");
    expect(await freed).toBeLessThan(10_000);
    expect(failures).toEqual([]);
  }
  finally
  {
    await bell.close();
  }
});

it("knows a computer by its token while its work runs, whatever the tenant", async () =>
{
  const reference = await add("tenant", "ana");
  expect(await line.expectToken(reference, "hash")).toBe(false);
  await line.takePlace(9);
  expect(await line.expectToken(reference, "hash")).toBe(true);
  expect(await line.byToken("hash")).toMatchObject({ ...reference, personId: "ana" });
  expect(await line.byToken("another")).toBeNull();
  await line.end(reference, "DONE");
  expect(await line.byToken("hash")).toBeNull();
});

it("gives each ended request to one pod to settle, again later until it is settled", async () =>
{
  const done = await add("tenant", "ana");
  const lost = await add("tenant", "bia");
  await line.takePlace(2);
  await line.takePlace(2);
  // Only now: another tenant that waits would go in before this one's second request.
  const late = await add("other", "ana");
  expect(await line.start(lost)).toBe(true);
  await line.end(done, "MONEY_LIMIT");
  await goBack(lost, "seen_at", 100);
  await goBack(late, "waits_until", 600);
  await line.endOverdue(90, 300);
  const taken = (await Promise.all([line.takeUnsettled(10), line.takeUnsettled(10), line.takeUnsettled(10)]))
    .flat();
  expect(new Map(taken.map(({ id, outcome }) => [id, outcome]))).toEqual(
    new Map([[done.id, "MONEY_LIMIT"], [lost.id, "FAILED"], [late.id, "WAITED_TOO_LONG"]]),
  );
  expect(taken).toHaveLength(3);
  expect(await line.takeUnsettled(10)).toEqual([]);
  await line.settled(done);
  await owner.query("UPDATE coding_request SET settle_after = settle_after - interval '61 seconds'");
  expect((await line.takeUnsettled(10)).map(({ id }) => id).sort()).toEqual([lost.id, late.id].sort());
  await owner.query("UPDATE coding_request SET settle_after = settle_after - interval '61 seconds'");
  expect(await line.takeUnsettled(10)).toEqual([]);
});

it("tells a request that never got a place from one whose computer did not start, and keeps a busy account", async () =>
{
  const unstarted = await add("tenant", "ana");
  await line.takePlace(1);
  const late = await add("tenant", "bia");
  await goBack(unstarted, "seen_at", 400);
  await goBack(late, "waits_until", 600);
  await line.endOverdue(90, 300);
  expect(await line.read(unstarted)).toMatchObject({ endReason: "LOST", outcome: "COULD_NOT_START" });
  expect(await line.read(late)).toMatchObject({ endReason: "WAITED_TOO_LONG", outcome: "WAITED_TOO_LONG" });
  const busy = await add("tenant", "ana");
  await line.takePlace(1);
  expect(await line.end(busy, "ACCOUNT_BUSY")).toMatchObject({ outcome: "ACCOUNT_BUSY" });
});

it("takes a person out of the line and of every request, and keeps the machine time", async () =>
{
  const running = await add("tenant", "ana");
  await line.takePlace(9);
  await line.start(running);
  const waiting = await add("tenant", "ana");
  const namesake = await add("other", "ana");
  const ended = await line.endPerson(running.scope, "ana");
  expect([...ended].sort()).toEqual([running.id, waiting.id].sort());
  expect(await line.endPerson(running.scope, "ana")).toHaveLength(2);
  await line.forgetPerson(running.scope, "ana");
  expect(await line.endPerson(running.scope, "ana")).toEqual([]);
  expect(await line.takeUnsettled(10)).toEqual([]);
  expect(await line.read(running)).toMatchObject({ personId: null, state: "DONE", machineSeconds: 1 });
  expect(await line.read(namesake)).toMatchObject({ personId: "ana", state: "WAITING" });
});

it("erases an agent whole, and leaves the other agents and the tenant of the same agent id as they were (#162)", async () =>
{
  const running = await add("tenant", "ana");
  await line.takePlace(9);
  await line.start(running);
  const waiting = await add("tenant", "bia");
  const { scope } = running;
  // Each of the others has one that ended and one that waits.
  const others = [await add("tenant", "ana", {}, "seller"), await add("other", "ana")];
  for (const other of others)
  {
    await line.endAgent(other.scope);
    await add(other.scope.tenantId, "ana", {}, other.scope.agentId);
  }
  const rows = async (): Promise<readonly unknown[]> =>
    (await owner.query<Record<string, unknown>>(
      "SELECT * FROM coding_request WHERE (tenant_id, agent_id) <> ('tenant', 'helper') ORDER BY id",
    ))
      .rows;
  const turns = async (): Promise<readonly unknown[]> =>
    (await owner.query<Record<string, unknown>>("SELECT tenant_id FROM coding_tenant_turn")).rows;
  const before = await rows();
  expect(before).toHaveLength(4);

  // What has not ended stays, because its computer may be running.
  expect(await line.forgetAgent(scope)).toBe(false);
  expect(await line.read(running)).toMatchObject({ state: "RUNNING" });
  expect([...await line.endAgent(scope)].sort()).toEqual([running.id, waiting.id].sort());
  expect(await line.endAgent(scope)).toHaveLength(2);
  expect(await line.forgetAgent(scope)).toBe(true);
  const { rows: left } = await owner.query(
    "SELECT id FROM coding_request WHERE (tenant_id, agent_id) = ('tenant', 'helper')",
  );
  expect(left).toEqual([]);
  expect(await rows()).toEqual(before);
  expect(await turns()).toEqual([{ tenant_id: "tenant" }]);

  // Again, there is nothing to do.
  expect(await line.endAgent(scope)).toEqual([]);
  expect(await line.forgetAgent(scope)).toBe(true);
  expect(await rows()).toEqual(before);

  // With the tenant's last agent goes its turn.
  const [seller] = others;
  if (seller === undefined) throw new Error("There is no other agent");
  await line.endAgent(seller.scope);
  expect(await line.forgetAgent(seller.scope)).toBe(true);
  expect(await turns()).toEqual([]);
  await expect(sql`SELECT coding_erase_agent()`.execute(database)).rejects.toThrow("acts for no agent");
  await expect(sql`DELETE FROM coding_request`.execute(database)).rejects.toThrow("permission denied");
});

it("gives the machine time of every tenant of one platform, by pages, and only of what started", async () =>
{
  const first = await add("a", "1");
  const second = await add("b", "1");
  const unstarted = await add("c", "1");
  for (let place = 0; place < 3; place++) await line.takePlace(9);
  for (const reference of [first, second])
  {
    await line.start(reference);
    await line.end(reference, "DONE");
  }
  await line.end(unstarted, "COULD_NOT_START");
  const period = {
    platformId: "app",
    from: new Date(Date.now() - 3_600_000).toISOString(),
    to: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const [one, ...others] = await line.usage({ ...period, most: 1 });
  expect(others).toEqual([]);
  if (one === undefined) throw new Error("There is no usage");
  expect(one).toMatchObject({ requestId: first.id, tenantId: "a", agentId: "helper", machineSeconds: 1 });
  expect(await line.usage({ ...period, after: one, most: 10 })).toMatchObject([{
    requestId: second.id,
    tenantId: "b",
    agentId: "helper",
  }]);
  expect(await line.usage({ ...period, platformId: "another", most: 10 })).toEqual([]);
  // The end of a period is not in it, to the last digit, so that two periods in a row never give one twice.
  expect(await line.usage({ ...period, to: one.finishedAt, most: 10 })).toEqual([]);
  expect(await line.usage({ ...period, from: one.finishedAt, most: 10 })).toHaveLength(2);
});
