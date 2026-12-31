import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import {
  providerAnonymousBalance,
  providerCaseHistoryScore,
} from "../src/application/provider/provider-ranking.ts";
import type {
  ProviderCaseOwner,
  ProviderHistoryScope,
} from "../src/domain/repositories/provider/i-provider-history-repository.ts";
import { PostgreSqlProviderHistory } from "../src/infrastructure/postgresql/history/postgresql-provider-history.ts";

const provider = "019d0000-0000-7000-8000-000000000001";
const other = "019d0000-0000-7000-8000-000000000002";
const mine: ProviderHistoryScope = { platformId: "app-1", tenantId: "customer-a", agentId: "tenant-a" };
const samePlatformOtherAgent: ProviderHistoryScope = {
  platformId: "app-1",
  tenantId: "customer-a",
  agentId: "tenant-b",
};
const otherPlatform: ProviderHistoryScope = {
  platformId: "app-2",
  tenantId: "customer-a",
  agentId: "tenant-a",
};
const ana: ProviderCaseOwner = { kind: "PERSON", id: "person-ana" };
const bia: ProviderCaseOwner = { kind: "PERSON", id: "person-bia" };

interface OfferCountRow
{
  readonly rows: number;
}

async function insideScope<T>(
  scope: ProviderHistoryScope,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T>
{
  const client = await pool.connect();
  try
  {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.platform_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.agent_id', $3, true)",
      [
        scope.platformId,
        scope.tenantId,
        scope.agentId,
      ],
    );
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  }
  finally
  {
    client.release();
  }
}

async function addNeighborsOffer(scope: ProviderHistoryScope, work: string): Promise<void>
{
  await insideScope(scope, async (client) =>
  {
    await client.query("INSERT INTO neighbors_offer (work_reference, message_id) VALUES ($1, 'message-1')", [
      work,
    ]);
  });
}

async function neighborsOffersOf(scope: ProviderHistoryScope): Promise<number>
{
  return await insideScope(scope, async (client) =>
  {
    const counted = await client.query<OfferCountRow>("SELECT count(*)::int AS rows FROM neighbors_offer");
    return counted.rows[0]?.rows ?? 0;
  });
}

let database: DatabaseEnvironment;
let pool: pg.Pool;
let history: PostgreSqlProviderHistory;

beforeAll(async () =>
{
  database = await startDatabaseEnvironment();
  pool = new pg.Pool({ connectionString: database.connectionUrl("providers"), max: 4 });
  history = new PostgreSqlProviderHistory(pool);
}, 300000);

afterAll(async () =>
{
  await pool.end();
  await database.stop();
}, 300000);

describe("Provider history", () =>
{
  it("keeps one row for a Case and a Provider and updates it with the latest outcome and contact", async () =>
  {
    await history.record(mine, { caseReference: "case-1", providerId: provider, owner: ana, selected: true });
    await history.record(mine, {
      caseReference: "case-1",
      providerId: provider,
      owner: ana,
      result: "RESOLVED",
      contact: { replied: true, firstReplyMinutes: 7 },
    });
    const read = await history.read(mine, ana, null, "case-1");
    const contributions = read.contributions.get(provider) ?? [];
    expect(contributions).toEqual([{
      outcome: { result: "RESOLVED" },
      selected: true,
      contact: { replied: true, firstReplyMinutes: 7 },
    }]);
    expect(providerCaseHistoryScore(contributions)).toBe(2);
  });

  it("shows an agent only its own rows, whatever the platform or the other agent wrote", async () =>
  {
    await history.record(samePlatformOtherAgent, {
      caseReference: "case-1",
      providerId: other,
      owner: ana,
      result: "FAILED",
    });
    await history.record(otherPlatform, {
      caseReference: "case-1",
      providerId: other,
      owner: ana,
      result: "FAILED",
    });
    expect((await history.read(mine, ana, null, "case-1")).contributions.has(other)).toBe(false);
    const raw = await pool.query("SELECT count(*)::int AS rows FROM provider_history");
    expect(raw.rows).toEqual([{ rows: 0 }]);
  });

  it("gives a direct platform and the same one through the Runtime the same rows", async () =>
  {
    // Both reach the service with the platform's own ids, so both name the same platform, agent and person.
    const direct: ProviderHistoryScope = { platformId: "app-3", tenantId: "customer-a", agentId: "tenant-z" };
    const throughRuntime: ProviderHistoryScope = {
      platformId: "app-3",
      tenantId: "customer-a",
      agentId: "tenant-z",
    };
    await history.record(direct, {
      caseReference: "case-9",
      providerId: provider,
      owner: bia,
      result: "RESOLVED",
    });
    await history.record(throughRuntime, {
      caseReference: "case-9",
      providerId: provider,
      owner: bia,
      contact: { replied: true },
    });
    const viaDirect = await history.read(direct, bia, null, "case-9");
    const viaRuntime = await history.read(throughRuntime, bia, null, "case-9");
    expect(viaRuntime.contributions).toEqual(viaDirect.contributions);
    expect(viaDirect.contributions.get(provider)).toEqual([{
      outcome: { result: "RESOLVED" },
      selected: false,
      contact: { replied: true },
    }]);
  });

  it("returns other agents' Cases only as bare counts that break ties, never the requester's own", async () =>
  {
    const tie = "019d0000-0000-7000-8000-000000000003";
    await history.record(samePlatformOtherAgent, {
      caseReference: "case-a",
      providerId: tie,
      owner: bia,
      result: "RESOLVED",
    });
    await history.record(otherPlatform, {
      caseReference: "case-b",
      providerId: tie,
      owner: bia,
      result: "RESOLVED",
    });
    await history.record(mine, { caseReference: "case-c", providerId: tie, owner: ana, result: "FAILED" });
    const read = await history.read(mine, ana, null, "case-c");
    expect(read.anonymous.get(tie)).toEqual({ resolved: 2, failed: 0 });
    expect(providerAnonymousBalance(read.anonymous.get(tie))).toBe(2);
    expect(Object.keys(read.anonymous.get(tie) ?? {}).sort()).toEqual(["failed", "resolved"]);
  });

  it("removes from every search a Provider that any agent found closed or not theirs", async () =>
  {
    const closed = "019d0000-0000-7000-8000-000000000004";
    await history.record(otherPlatform, {
      caseReference: "case-d",
      providerId: closed,
      owner: bia,
      contact: { replied: true },
      contactOutcome: "WRONG_NUMBER",
    });
    expect((await history.read(mine, ana, null, "case-e")).closedProviderIds).toContain(closed);
  });

  it("excludes a Provider that refused this Case from this Case only", async () =>
  {
    const refuser = "019d0000-0000-7000-8000-000000000005";
    await history.record(mine, {
      caseReference: "case-f",
      providerId: refuser,
      owner: ana,
      contact: { replied: true },
      contactOutcome: "REFUSED",
    });
    expect((await history.read(mine, ana, null, "case-f")).refusedProviderIds).toEqual([refuser]);
    expect((await history.read(mine, ana, null, "case-g")).refusedProviderIds).toEqual([]);
  });

  it("keeps preferences per person or group, an AVOID winning over a PREFER", async () =>
  {
    const group: ProviderCaseOwner = { kind: "GROUP", id: "group-1" };
    await history.setPreference(mine, ana, provider, "PREFER");
    await history.setPreference(mine, group, provider, "AVOID");
    await history.setPreference(mine, ana, other, "PREFER");
    expect(await history.preferences(mine, [ana, group])).toEqual({
      preferredProviderIds: [other],
      avoidedProviderIds: [provider],
    });
    await history.setPreference(mine, group, provider, null);
    const preferred = (await history.preferences(mine, [ana, group])).preferredProviderIds;
    expect([...preferred].sort()).toEqual([provider, other].sort());
    expect(await history.preferences(samePlatformOtherAgent, [ana, group])).toEqual({
      preferredProviderIds: [],
      avoidedProviderIds: [],
    });
  });

  it("accepts any non-empty id of a sensible length as text and refuses an empty or huge one", async () =>
  {
    const odd: ProviderCaseOwner = { kind: "PERSON", id: "5520999990000@s.whatsapp.net" };
    await history.record(mine, {
      caseReference: "ref with spaces",
      providerId: provider,
      owner: odd,
      selected: true,
    });
    expect((await history.read(mine, odd, null, "ref with spaces")).contributions.get(provider)).toHaveLength(
      1,
    );
    await expect(history.record(mine, {
      caseReference: "case-x",
      providerId: provider,
      owner: { kind: "PERSON", id: "" },
    })).rejects.toThrow();
    await expect(history.record(mine, {
      caseReference: "case-x",
      providerId: provider,
      owner: { kind: "PERSON", id: "x".repeat(201) },
    })).rejects.toThrow();
    await expect(
      history.record(
        { platformId: "", tenantId: "customer-a", agentId: "t" },
        { caseReference: "case-x", providerId: provider, owner: ana },
      ),
    ).rejects.toThrow();
  });

  it("weighs the history of every Group the requester belongs to in a personal Case, and only that Group's in a Group's Case", async () =>
  {
    const own: ProviderHistoryScope = {
      platformId: "app-groups",
      tenantId: "customer-a",
      agentId: "tenant-groups",
    };
    // Providers of this test alone: the anonymous balance counts every other agent's rows, so the shared ones carry
    // what the tests before wrote.
    const provider = "019d0000-0000-7000-8000-0000000000a1";
    const other = "019d0000-0000-7000-8000-0000000000a2";
    const teamA: ProviderCaseOwner = { kind: "GROUP", id: "group-a" };
    const teamB: ProviderCaseOwner = { kind: "GROUP", id: "group-b" };
    await history.record(own, {
      caseReference: "case-a",
      providerId: provider,
      owner: teamA,
      result: "RESOLVED",
    });
    await history.record(own, {
      caseReference: "case-b",
      providerId: other,
      owner: teamB,
      result: "RESOLVED",
    });
    const personal = await history.read(own, ana, null, "case-p", ["group-a"]);
    expect(personal.contributions.has(provider)).toBe(true);
    expect(personal.contributions.has(other)).toBe(false);
    // What the audience's own Cases did is not counted again as the anonymous balance of others.
    expect(personal.anonymous.get(provider)).toBeUndefined();
    expect(personal.anonymous.get(other)?.resolved).toBe(1);
    // Told of no Group, a personal Case weighs only the person's own.
    expect((await history.read(own, ana, null, "case-p")).contributions.has(provider)).toBe(false);
    // A Group's Case weighs that Group alone, however many the requester belongs to.
    const inA = await history.read(own, ana, "group-a", "case-a", ["group-a", "group-b"]);
    expect(inA.contributions.has(provider)).toBe(true);
    expect(inA.contributions.has(other)).toBe(false);
  });

  it("erases a person's rows and preferences and leaves everyone else's", async () =>
  {
    await history.erasePerson(mine, ana.id);
    const read = await history.read(mine, ana, null, "case-1");
    expect(read.contributions.size).toBe(0);
    expect((await history.preferences(mine, [ana])).preferredProviderIds).toEqual([]);
    const kept = await history.read(
      { platformId: "app-3", tenantId: "customer-a", agentId: "tenant-z" },
      bia,
      null,
      "case-9",
    );
    expect(kept.contributions.get(provider)).toHaveLength(1);
  });

  it("erases a group's rows and preferences in its agent only, leaving the Providers and everyone else's rows", async () =>
  {
    const team: ProviderCaseOwner = { kind: "GROUP", id: "group-team" };
    const sameGroupIdElsewhere: ProviderHistoryScope = {
      platformId: "app-1",
      tenantId: "customer-a",
      agentId: "tenant-b",
    };
    for (const scope of [mine, sameGroupIdElsewhere])
    {
      await history.record(scope, {
        caseReference: "case-g",
        providerId: provider,
        owner: team,
        result: "RESOLVED",
      });
      await history.setPreference(scope, team, provider, "AVOID");
    }
    await history.record(mine, {
      caseReference: "case-p",
      providerId: other,
      owner: bia,
      result: "RESOLVED",
    });
    await history.eraseGroup(mine, team.id);
    expect((await history.read(mine, bia, team.id, "case-g")).contributions.has(provider)).toBe(false);
    expect((await history.preferences(mine, [team])).avoidedProviderIds).toEqual([]);
    // The same group id in another agent, and a person's own Cases, stay.
    expect((await history.preferences(sameGroupIdElsewhere, [team])).avoidedProviderIds).toEqual([provider]);
    expect((await history.read(mine, bia, null, "case-p")).contributions.get(other)).toHaveLength(1);
  });

  it("keeps two customers of one platform apart when their agents have the same id, and erases one without the other", async () =>
  {
    const first: ProviderHistoryScope = {
      platformId: "app-two",
      tenantId: "customer-1",
      agentId: "same-agent",
    };
    const second: ProviderHistoryScope = {
      platformId: "app-two",
      tenantId: "customer-2",
      agentId: "same-agent",
    };
    const team: ProviderCaseOwner = { kind: "GROUP", id: "group-two" };
    for (const scope of [first, second])
    {
      await history.record(scope, {
        caseReference: "case-two",
        providerId: provider,
        owner: ana,
        result: "RESOLVED",
      });
      await history.setPreference(scope, team, other, "AVOID");
    }
    // The very same ids on both sides: each customer reads only its own.
    expect((await history.preferences(first, [team])).avoidedProviderIds).toEqual([other]);
    expect((await history.preferences(second, [team])).avoidedProviderIds).toEqual([other]);
    await history.eraseAgent(first);
    expect((await history.preferences(first, [team])).avoidedProviderIds).toEqual([]);
    expect((await history.read(first, ana, null, "case-two")).contributions.get(provider)).toBeUndefined();
    expect((await history.preferences(second, [team])).avoidedProviderIds).toEqual([other]);
    expect((await history.read(second, ana, null, "case-two")).contributions.get(provider)).toHaveLength(1);
  });

  it("erases an agent with its history, preferences and neighbors offers, leaves the others as they were, and asking again changes nothing", async () =>
  {
    const gone: ProviderHistoryScope = {
      platformId: "app-erase",
      tenantId: "customer-a",
      agentId: "tenant-gone",
    };
    const kept: ProviderHistoryScope = {
      platformId: "app-erase",
      tenantId: "customer-a",
      agentId: "tenant-kept",
    };
    const team: ProviderCaseOwner = { kind: "GROUP", id: "group-erase" };
    const offersOf = async (scope: ProviderHistoryScope): Promise<number> =>
    {
      const client = await pool.connect();
      try
      {
        await client.query("BEGIN");
        await client.query(
          "SELECT set_config('app.platform_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.agent_id', $3, true)",
          [
            scope.platformId,
            scope.tenantId,
            scope.agentId,
          ],
        );
        const counted = await client.query<OfferCountRow>(
          "SELECT count(*)::int AS rows FROM neighbors_offer",
        );
        await client.query("ROLLBACK");
        return counted.rows[0]?.rows ?? 0;
      }
      finally
      {
        client.release();
      }
    };
    for (const scope of [gone, kept])
    {
      await history.record(scope, {
        caseReference: "case-e",
        providerId: provider,
        owner: ana,
        result: "RESOLVED",
      });
      await history.record(scope, {
        caseReference: "case-t",
        providerId: other,
        owner: team,
        result: "FAILED",
      });
      await history.setPreference(scope, ana, provider, "PREFER");
      await history.setPreference(scope, team, other, "AVOID");
      const client = await pool.connect();
      try
      {
        await client.query("BEGIN");
        await client.query(
          "SELECT set_config('app.platform_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.agent_id', $3, true)",
          [
            scope.platformId,
            scope.tenantId,
            scope.agentId,
          ],
        );
        await client.query(
          "INSERT INTO neighbors_offer (work_reference, message_id) VALUES ('work-1', 'message-1')",
        );
        await client.query("COMMIT");
      }
      finally
      {
        client.release();
      }
    }
    await history.eraseAgent(gone);
    expect((await history.read(gone, ana, null, "case-e")).contributions.size).toBe(0);
    expect(await history.preferences(gone, [ana, team])).toEqual({
      preferredProviderIds: [],
      avoidedProviderIds: [],
    });
    expect(await offersOf(gone)).toBe(0);
    expect((await history.read(kept, ana, null, "case-x")).contributions.get(provider)).toHaveLength(1);
    expect(await history.preferences(kept, [ana, team])).toEqual({
      preferredProviderIds: [provider],
      avoidedProviderIds: [other],
    });
    expect(await offersOf(kept)).toBe(1);
    await history.eraseAgent(gone);
    expect(await offersOf(kept)).toBe(1);
    expect((await history.preferences(kept, [ana, team])).preferredProviderIds).toEqual([provider]);
  });

  it("erases a customer: every agent's history, preferences and offers go, another customer with the same agent id keeps its own, and a second run changes nothing", async () =>
  {
    const team: ProviderCaseOwner = { kind: "GROUP", id: "group-customer" };
    const first: ProviderHistoryScope = {
      platformId: "app-customer",
      tenantId: "customer-gone",
      agentId: "agent-1",
    };
    const second: ProviderHistoryScope = { ...first, agentId: "agent-2" };
    const neighbour: ProviderHistoryScope = { ...first, tenantId: "customer-kept" };
    for (const scope of [first, second, neighbour])
    {
      await history.record(scope, {
        caseReference: "case-c",
        providerId: provider,
        owner: ana,
        result: "RESOLVED",
      });
      await history.record(scope, {
        caseReference: "case-g",
        providerId: other,
        owner: team,
        result: "FAILED",
      });
      await history.setPreference(scope, ana, provider, "PREFER");
      await history.setPreference(scope, team, other, "AVOID");
      await addNeighborsOffer(scope, "work-1");
    }
    // Asked for the whole customer, with no agent, it reaches every agent's rows: that is what the last agent's step needs.
    await history.eraseTenant({ platformId: first.platformId, tenantId: first.tenantId });
    for (const gone of [first, second])
    {
      expect((await history.read(gone, ana, null, "case-c")).contributions.size).toBe(0);
      expect(await history.preferences(gone, [ana, team])).toEqual({
        preferredProviderIds: [],
        avoidedProviderIds: [],
      });
      expect(await neighborsOffersOf(gone)).toBe(0);
    }
    expect((await history.read(neighbour, ana, null, "case-x")).contributions.get(provider)).toHaveLength(1);
    expect(await history.preferences(neighbour, [ana, team])).toEqual({
      preferredProviderIds: [provider],
      avoidedProviderIds: [other],
    });
    expect(await neighborsOffersOf(neighbour)).toBe(1);
    // Asked as one agent, it reaches the same: the agent is not what the function looks at.
    await history.eraseTenant(first);
    expect(await neighborsOffersOf(neighbour)).toBe(1);
    // A call that names no customer reaches nothing.
    await history.eraseTenant({ ...neighbour, tenantId: "" });
    expect(await neighborsOffersOf(neighbour)).toBe(1);
    expect((await history.preferences(neighbour, [ana, team])).preferredProviderIds).toEqual([provider]);
  });

  it("merges a work's contacts as they come: answered, then chosen, then answered again is one row with both set", async () =>
  {
    const scope: ProviderHistoryScope = {
      platformId: "app-merge",
      tenantId: "customer-a",
      agentId: "tenant-m",
    };
    const merging = "019d0000-0000-7000-8000-0000000000a1";
    const owner: ProviderCaseOwner = { kind: "PERSON", id: "person-merge" };
    const work = "0199e000-0000-7000-8000-0000000000a1";
    await history.record(scope, {
      caseReference: work,
      providerId: merging,
      owner,
      selected: false,
      contact: { replied: true, firstReplyMinutes: 4 },
    });
    await history.record(scope, {
      caseReference: work,
      providerId: merging,
      owner,
      selected: true,
      contact: { replied: true, firstReplyMinutes: 4 },
    });
    // A later call that knows less (not replied, not selected, no minutes) erases nothing.
    await history.record(scope, {
      caseReference: work,
      providerId: merging,
      owner,
      selected: false,
      contact: { replied: false },
    });
    await history.record(scope, {
      caseReference: work,
      providerId: merging,
      owner,
      selected: true,
      result: "RESOLVED",
      contact: { replied: true, firstReplyMinutes: 9 },
    });
    await history.record(scope, {
      caseReference: work,
      providerId: merging,
      owner,
      selected: false,
      contactOutcome: "REFUSED",
      contact: { replied: false },
    });
    const read = await history.read(scope, owner, null, work);
    expect(read.contributions.get(merging)).toEqual([{
      outcome: { result: "RESOLVED" },
      selected: true,
      // The first reply stays the first one, and a reply is never taken back.
      contact: { replied: true, firstReplyMinutes: 4 },
    }]);
    expect(read.refusedProviderIds).toEqual([merging]);
  });

  it("leaves a Provider that refused out of that work's searches only, while the work is still open", async () =>
  {
    const scope: ProviderHistoryScope = {
      platformId: "app-refuse",
      tenantId: "customer-a",
      agentId: "tenant-r",
    };
    const refuser = "019d0000-0000-7000-8000-0000000000b1";
    const owner: ProviderCaseOwner = { kind: "PERSON", id: "person-refuse" };
    const openWork = "0199e000-0000-7000-8000-0000000000b1";
    const otherWork = "0199e000-0000-7000-8000-0000000000b2";
    await history.record(scope, {
      caseReference: openWork,
      providerId: refuser,
      owner,
      contactOutcome: "REFUSED",
      contact: { replied: true, firstReplyMinutes: 2 },
    });
    expect((await history.read(scope, owner, null, openWork)).refusedProviderIds).toEqual([refuser]);
    expect((await history.read(scope, owner, null, otherWork)).refusedProviderIds).toEqual([]);
    // A search that knows no work leaves out only closed and wrong-number Providers.
    const unscoped = await history.read(scope, owner, null, null);
    expect(unscoped.refusedProviderIds).toEqual([]);
    expect(unscoped.closedProviderIds).not.toContain(refuser);
  });

  it("leaves a Provider found closed out of everyone's next search at once, for a person and for a group's member", async () =>
  {
    const closedScope: ProviderHistoryScope = {
      platformId: "app-closed",
      tenantId: "customer-a",
      agentId: "tenant-c",
    };
    const closed = "019d0000-0000-7000-8000-0000000000c1";
    const wrongNumber = "019d0000-0000-7000-8000-0000000000c2";
    const asker: ProviderCaseOwner = { kind: "PERSON", id: "person-other" };
    await history.record(closedScope, {
      caseReference: "0199e000-0000-7000-8000-0000000000c1",
      providerId: closed,
      owner: { kind: "PERSON", id: "person-closer" },
      contactOutcome: "CLOSED",
      contact: { replied: true, firstReplyMinutes: 1 },
    });
    await history.record(closedScope, {
      caseReference: "0199e000-0000-7000-8000-0000000000c2",
      providerId: wrongNumber,
      owner: { kind: "GROUP", id: "group-closer" },
      contactOutcome: "WRONG_NUMBER",
      contact: { replied: true, firstReplyMinutes: 1 },
    });
    for (const workReference of [null, "0199e000-0000-7000-8000-0000000000c3"])
    {
      const read = await history.read(closedScope, asker, "group-asker", workReference);
      // A Provider any agent found closed is out of every search, so the ones other tests closed are in it too.
      expect(read.closedProviderIds.filter((id) => id === closed || id === wrongNumber).sort()).toEqual([
        closed,
        wrongNumber,
      ]);
    }
  });
});
