import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { LineRequest, PlaceKind } from "../../../src/domain/repositories/i-browser-line.ts";
import { PostgreSqlBrowserLine } from "../../../src/infrastructure/postgresql/postgresql-browser-line.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

let environment: DatabaseEnvironment;
let owner: pg.Client;
/** Two pods on the same line. */
let first: PostgreSqlBrowserLine;
let second: PostgreSqlBrowserLine;
const podA = "10.0.0.1:3000";
const podB = "10.0.0.2:3000";
const failures: unknown[] = [];

interface TimesRow
{
  readonly state: string;
  readonly seconds: number;
}

interface CountRow
{
  readonly count: number;
}

function lineOf(): PostgreSqlBrowserLine
{
  return new PostgreSqlBrowserLine({
    connectionString: environment.connectionUrl("web_browser"),
    deadAfterSeconds: 30,
    keepDays: 90,
    failed: (error) => failures.push(error),
  });
}

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new pg.Client({ connectionString: environment.connectionUrl("web_browser_owner") });
  await owner.connect();
  first = lineOf();
  second = lineOf();
});

afterEach(async () =>
{
  await owner.query("DELETE FROM browser_request");
  await owner.query("DELETE FROM browser_tenant_turn");
});

afterAll(async () =>
{
  await first.close();
  await second.close();
  await owner.end();
  await environment.stop();
  expect(failures).toEqual([]);
});

/** Enters the line for a tenant and gives the id of the request. */
async function enter(
  tenantId: string,
  kind: PlaceKind = "SESSION",
  change: Partial<LineRequest> = {},
): Promise<string>
{
  const id = randomUUID();
  await first.enter({
    id,
    clientId: "runtime",
    platformId: "app",
    tenantId,
    agentId: "agent-1",
    kind,
    tenantMost: 10,
    personMost: 1,
    waitMs: 60_000,
    pod: podA,
    ...change,
  });
  return id;
}

async function next(line = first, kind: PlaceKind = "SESSION", pod = podA): Promise<string | null>
{
  return (await line.giveNext(kind, pod))?.id ?? null;
}

it("serves the tenants in turns, and each one's requests in the order they came", async () =>
{
  const a1 = await enter("a");
  const a2 = await enter("a");
  const a3 = await enter("a");
  const b1 = await enter("b");
  expect([await next(), await next(), await next(), await next(), await next()]).toEqual([
    a1,
    b1,
    a2,
    a3,
    null,
  ]);
});

it("never gives a tenant more than its most, whatever the pods that give at once, and another tenant goes in", async () =>
{
  for (let count = 0; count < 12; count += 1) await enter("a", "SESSION", { tenantMost: 3 });
  const other = await enter("b");
  const given = await Promise.all(
    Array.from(
      { length: 16 },
      (_, index) => index % 2 === 0 ? next(first, "SESSION", podA) : next(second, "SESSION", podB),
    ),
  );
  // One that found the tenant's turn held by another pod got nothing: it looks again, as the pods do.
  while (await next(second, "SESSION", podB) !== null);
  const running = await owner.query<CountRow>(
    "SELECT count(*)::integer AS count FROM browser_request WHERE state = 'RUNNING' AND tenant_id = 'a'",
  );
  expect(running.rows[0]?.count).toBe(3);
  const ids = given.filter((id) => id !== null);
  expect(new Set(ids).size).toBe(ids.length);
  const [outcome] = await first.outcomes([other]);
  expect(outcome?.id).toBe(other);
  expect([podA, podB]).toContain(outcome?.pod);
});

it("keeps a person at their most waiting, serves the tenant's other people, and forgets who it was at the end", async () =>
{
  const ana1 = await enter("a", "SESSION", { personId: "ana" });
  const ana2 = await enter("a", "SESSION", { personId: "ana" });
  const bia = await enter("a", "SESSION", { personId: "bia" });
  const nobodys = [await enter("a"), await enter("a")];
  expect([await next(), await next(), await next(), await next(), await next()]).toEqual([
    ana1,
    bia,
    ...nobodys,
    null,
  ]);
  await first.end(ana1);
  expect(await next()).toBe(ana2);
  const named = await owner.query<CountRow>(
    "SELECT count(*)::integer AS count FROM browser_request WHERE state = 'DONE' AND person_id IS NOT NULL",
  );
  expect(named.rows[0]?.count).toBe(0);
});

it("counts apart the people of two agents of a tenant who have the same id", async () =>
{
  const ofMain = await enter("a", "SESSION", { agentId: "main", personId: "1" });
  const ofMainAgain = await enter("a", "SESSION", { agentId: "main", personId: "1" });
  const ofSales = await enter("a", "SESSION", { agentId: "sales", personId: "1" });
  expect([await next(), await next(), await next()]).toEqual([ofMain, ofSales, null]);
  await first.end(ofMain);
  expect(await next()).toBe(ofMainAgain);
});

it("lists what had a place and ended in a period, page by page, and nothing that only waited", async () =>
{
  const ids = [await enter("a"), await enter("b"), await enter("c")];
  await first.end(await enter("a"));
  const others = await enter("a", "SESSION", { platformId: "other" });
  while (await next() !== null);
  for (const id of [...ids, others]) await first.end(id);
  const period = {
    platformId: "app",
    from: new Date(Date.now() - 3_600_000),
    to: new Date(Date.now() + 3_600_000),
  };
  const page = await first.finished(period, 2);
  expect(page.map((request) => [request.id, request.tenantId])).toEqual([[ids[0], "a"], [ids[1], "b"]]);
  expect((await first.finished({ ...period, after: page[1]?.id }, 2)).map((request) => request.id)).toEqual([
    ids[2],
  ]);
  expect(await first.finished({ ...period, from: period.to }, 2)).toEqual([]);
});

it("counts each kind of place apart, and each platform's tenant apart from another's with the same id", async () =>
{
  const session = await enter("a", "SESSION", { tenantMost: 1 });
  const page = await enter("a", "SITE", { tenantMost: 1 });
  const other = await enter("a", "SESSION", { tenantMost: 1, platformId: "other" });
  expect(new Set([await next(), await next()])).toEqual(new Set([session, other]));
  expect(await next(first, "SITE")).toBe(page);
});

it("counts the places of a tenant over all its agents, and never with another tenant's agent of the same id", async () =>
{
  const main = await enter("a", "SESSION", { tenantMost: 1, agentId: "main" });
  const sales = await enter("a", "SESSION", { tenantMost: 1, agentId: "sales" });
  const ofNoAgent = await enter("a", "SESSION", { tenantMost: 1, agentId: null });
  const ofAnother = await enter("b", "SESSION", { tenantMost: 1, agentId: "main" });
  expect([await next(), await next(), await next()]).toEqual([main, ofAnother, null]);
  await first.end(main);
  expect([await next(), await next()]).toEqual([sales, null]);
  await first.end(sales);
  expect(await next()).toBe(ofNoAgent);
  await first.end(ofNoAgent);
  await first.end(ofAnother);
  const day = 86_400_000;
  const period = { platformId: "app", from: new Date(Date.now() - day), to: new Date(Date.now() + day) };
  const ended = await first.finished(period, 10);
  expect(ended.map((request) => [request.id, request.tenantId, request.agentId])).toEqual([
    [main, "a", "main"],
    [sales, "a", "sales"],
    [ofNoAgent, "a", null],
    [ofAnother, "b", "main"],
  ]);
});

it("gives a page only to the pod that was asked for it, and a session to any pod", async () =>
{
  const page = await enter("a", "CONVERSATION");
  const session = await enter("a");
  expect(await next(second, "CONVERSATION", podB)).toBeNull();
  expect(await next(first, "CONVERSATION", podA)).toBe(page);
  expect(await next(second, "SESSION", podB)).toBe(session);
  expect(await first.outcomes([page, session])).toEqual(
    expect.arrayContaining([{ id: page, pod: podA }, { id: session, pod: podB }]),
  );
});

it("gives no place to a request whose time passed or that ended while it waited", async () =>
{
  await enter("a", "SESSION", { waitMs: 1 });
  const gone = await enter("a");
  expect(await first.end(gone)).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await next()).toBeNull();
  await first.sweep();
  const left = await owner.query<CountRow>(
    "SELECT count(*)::integer AS count FROM browser_request WHERE state <> 'DONE'",
  );
  expect(left.rows[0]?.count).toBe(0);
});

it("measures a place from when it is given until it is free, without the wait, and only for whoever asked", async () =>
{
  const id = await enter("a");
  await owner.query("UPDATE browser_request SET requested_at = requested_at - interval '50 seconds'");
  expect(await next()).toBe(id);
  expect(await second.useOf(id, "runtime")).toEqual({ machineSeconds: null });
  await owner.query("UPDATE browser_request SET started_at = started_at - interval '90.2 seconds'");
  const seconds = await first.end(id);
  expect(seconds).toBe(91);
  expect(await first.end(id)).toBe(91);
  expect(await second.useOf(id, "runtime")).toEqual({ machineSeconds: 91 });
  expect(await second.useOf(id, "other")).toBeNull();
});

it("ends what a dead pod held at its last sign of life, gives its place to the next, and tells the pod if it comes back", async () =>
{
  const held = await enter("a", "SESSION", { tenantMost: 1 });
  expect(await next()).toBe(held);
  const waiting = await enter("a", "SESSION", { tenantMost: 1 });
  expect(await next(second, "SESSION", podB)).toBeNull();
  await owner.query(
    `UPDATE browser_request SET started_at = started_at - interval '100 seconds', seen_at = seen_at - interval '40 seconds'
     WHERE id = $1`,
    [held],
  );
  await second.sweep();
  const times = await owner.query<TimesRow>(
    "SELECT state, round(extract(epoch FROM ended_at - started_at))::integer AS seconds FROM browser_request WHERE id = $1",
    [held],
  );
  expect(times.rows[0]).toEqual({ state: "DONE", seconds: 60 });
  expect(await next(second, "SESSION", podB)).toBe(waiting);
  expect(await first.keepAlive([held, waiting])).toEqual([waiting]);
});

it("forgets what ended long ago and keeps the rest", async () =>
{
  const old = await enter("a");
  const recent = await enter("a");
  await first.end(old);
  await first.end(recent);
  await owner.query("UPDATE browser_request SET ended_at = ended_at - interval '91 days' WHERE id = $1", [
    old,
  ]);
  await first.sweep();
  expect(await first.useOf(old, "runtime")).toBeNull();
  expect(await first.useOf(recent, "runtime")).toEqual({ machineSeconds: 0 });
});

it("wakes the other pods when a session waits, gets a place or ends", async () =>
{
  let woken = 0;
  const listening = lineOf();
  listening.listen(() =>
  {
    woken += 1;
  });
  const wokenPast = async (count: number): Promise<void> =>
  {
    const until = Date.now() + 5000;
    while (woken <= count && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(woken).toBeGreaterThan(count);
  };
  await wokenPast(0);
  let before = woken;
  const id = await enter("a");
  await wokenPast(before);
  before = woken;
  await next(second, "SESSION", podB);
  await wokenPast(before);
  before = woken;
  await second.end(id);
  await wokenPast(before);
  await listening.close();
});
