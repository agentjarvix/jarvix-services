import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantCashbookAnswerSchema } from "./support/answers.ts";
import {
  application,
  call,
  groupCall,
  type McpHarness,
  otherApplication,
  privateCall,
  startHarness,
} from "./support/mcp-harness.ts";
import { cashbooksOf, openedCashbook, refusal } from "./support/world.ts";

let harness: McpHarness;
let tenantId: string;

beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

/** What a person's private call lists, with the groups they are in. */
const inGroups = { "x-jarvix-person-groups": "group-1" };

describe("criterion 10: a group's cashbooks are visible to its members only, a person's to that person only", () =>
{
  it("opens a person's own cashbook only to that person", async () =>
  {
    const one = privateCall("person-1", inGroups);
    const mine = await openedCashbook(harness, one, { owner: "ME", name: "Casa", currency: "BRL" });
    expect((await cashbooksOf(harness, one)).map(({ id }) => id)).toEqual([mine.id]);
    expect(await cashbooksOf(harness, privateCall("person-2"))).toEqual([]);
    expect(refusal(await call(harness, privateCall("person-2"), "get_balances", { cashbookId: mine.id })))
      .toBeDefined();
  });

  it("opens a group's cashbook to its members and to nobody else", async () =>
  {
    const member = privateCall("person-1", inGroups);
    const family = await openedCashbook(harness, member, {
      owner: "GROUP",
      groupId: "group-1",
      name: "Família",
      currency: "BRL",
    });
    expect((await cashbooksOf(harness, member)).map(({ id }) => id)).toContain(family.id);
    // Someone the call does not say is in the group, or says is in no group, does not see it.
    expect(
      (await cashbooksOf(harness, privateCall("person-3", { "x-jarvix-person-groups": "group-2" }))).map((
        { id },
      ) => id),
    )
      .not.toContain(family.id);
    expect(await cashbooksOf(harness, privateCall("person-3"))).toEqual([]);
    expect(
      refusal(
        await call(
          harness,
          privateCall("person-3", { "x-jarvix-person-groups": "group-2" }),
          "save_cashbook",
          {
            owner: "GROUP",
            groupId: "group-1",
            name: "Outro",
            currency: "BRL",
          },
        ),
      ),
    ).toBeDefined();
  });

  it("in a group's conversation opens that group's cashbooks, never the person's own", async () =>
  {
    const own = await openedCashbook(harness, privateCall("person-5"), {
      owner: "ME",
      name: "Pessoal",
      currency: "BRL",
    });
    const shared = await openedCashbook(
      harness,
      privateCall("person-5", { "x-jarvix-person-groups": "group-5" }),
      {
        owner: "GROUP",
        groupId: "group-5",
        name: "Viagem",
        currency: "BRL",
      },
    );
    const inTheGroup = groupCall("person-5", "group-5", { "x-jarvix-group-members": "person-5,person-6" });
    const opened = (await cashbooksOf(harness, inTheGroup)).map(({ id }) => id);
    expect(opened).toEqual([shared.id]);
    expect(opened).not.toContain(own.id);
    expect(refusal(await call(harness, inTheGroup, "get_balances", { cashbookId: own.id }))).toBeDefined();
    expect(
      refusal(
        await call(harness, inTheGroup, "save_cashbook", { owner: "ME", name: "Pessoal 2", currency: "BRL" }),
      ),
    ).toBeDefined();
  });

  it("keeps the same ids of another application or tenant apart", async () =>
  {
    const mine = await openedCashbook(harness, privateCall("person-7"), {
      owner: "ME",
      name: "Casa",
      currency: "BRL",
    });
    expect(
      await cashbooksOf(harness, {
        ...privateCall("person-7"),
        headers: { ...privateCall("person-7").headers, "x-jarvix-tenant": "t-2" },
      }),
    )
      .toEqual([]);
    expect(
      await cashbooksOf(harness, {
        ...privateCall("person-7"),
        headers: { ...privateCall("person-7").headers, "x-jarvix-application": "app-b" },
      }),
    )
      .toEqual([]);
    expect(mine.id).toBeDefined();
  });
});

describe("criterion 13: the tenant's cashbook opens only for a person the application names in the call", () =>
{
  it("is made by the application, on nobody's behalf", async () =>
  {
    const made = await call(harness, application, "save_tenant_cashbook", {
      name: "Academia",
      currency: "BRL",
    }, "APPLICATION");
    tenantId = TenantCashbookAnswerSchema.parse(made).cashbook.id;
    expect(tenantId).toBeDefined();
  });

  it("does not open when the call says nothing about it, or says it is not so", async () =>
  {
    expect(await cashbooksOf(harness, privateCall("manager"))).toEqual([]);
    for (const junk of ["false", "TRUE", "1", "yes", ""])
    {
      const caller = privateCall("manager", { "x-jarvix-tenant-access": junk });
      expect((await cashbooksOf(harness, caller)).map(({ id }) => id)).not.toContain(tenantId);
      expect(refusal(await call(harness, caller, "get_balances", { cashbookId: tenantId }))).toBeDefined();
    }
  });

  it("opens, to see and to change, when the call says it is so", async () =>
  {
    const caller = privateCall("manager", { "x-jarvix-tenant-access": "true" });
    const opened = await cashbooksOf(harness, caller);
    expect(opened.map(({ id }) => id)).toContain(tenantId);
    expect(refusal(await call(harness, caller, "get_balances", { cashbookId: tenantId }))).toBeUndefined();
    expect(
      refusal(
        await call(harness, caller, "save_finance_account", {
          cashbookId: tenantId,
          name: "Caixa",
          kind: "MONEY",
        }),
      ),
    ).toBeUndefined();
  });

  it("is lost as soon as the application stops naming the person", async () =>
  {
    const named = privateCall("manager", { "x-jarvix-tenant-access": "true" });
    expect((await cashbooksOf(harness, named)).map(({ id }) => id)).toContain(tenantId);
    // The next call of the same person carries no tenant access: nothing was kept from the one before.
    expect((await cashbooksOf(harness, privateCall("manager"))).map(({ id }) => id)).not.toContain(tenantId);
  });

  it("does not open for a call on nobody's behalf, even through the model's path", async () =>
  {
    const nobody = {
      access: "access-of-app-a",
      headers: { "x-jarvix-tenant": "t-1", "x-jarvix-tenant-access": "true" },
    };
    expect(refusal(await call(harness, nobody, "list_cashbooks", {}))).toBeDefined();
    expect(refusal(await call(harness, nobody, "get_balances", { cashbookId: tenantId }))).toBeDefined();
  });

  it("does not open in a group's conversation, even when the access is true, and opens that group's own", async () =>
  {
    const family = await openedCashbook(
      harness,
      privateCall("manager", { "x-jarvix-person-groups": "group-9" }),
      {
        owner: "GROUP",
        groupId: "group-9",
        name: "Equipe",
        currency: "BRL",
      },
    );
    const inTheGroup = groupCall("manager", "group-9", { "x-jarvix-tenant-access": "true" });
    expect((await cashbooksOf(harness, inTheGroup)).map(({ id }) => id)).toEqual([family.id]);
    expect(refusal(await call(harness, inTheGroup, "get_balances", { cashbookId: tenantId }))).toBeDefined();
    expect(
      refusal(
        await call(harness, inTheGroup, "save_finance_account", {
          cashbookId: tenantId,
          name: "Outra",
          kind: "MONEY",
        }),
      ),
    ).toBeDefined();
    expect(
      refusal(
        await call(harness, inTheGroup, "save_cashbook", { owner: "TENANT", name: "Outra", currency: "BRL" }),
      ),
    ).toBeDefined();
    // The person's own cashbooks do not open in the group either.
    const own = await openedCashbook(harness, privateCall("manager"), {
      owner: "ME",
      name: "Dele",
      currency: "BRL",
    });
    expect(refusal(await call(harness, inTheGroup, "get_balances", { cashbookId: own.id }))).toBeDefined();
    expect(refusal(await call(harness, inTheGroup, "get_balances", { cashbookId: family.id })))
      .toBeUndefined();
  });

  it("is never reached by the application of another tenant or application", async () =>
  {
    expect(
      refusal(
        await call(harness, otherApplication, "save_tenant_account", {
          cashbookId: tenantId,
          name: "X",
          kind: "MONEY",
        }, "APPLICATION"),
      ),
    ).toBeDefined();
  });

  it("is not reached by the application through a person's or a group's cashbook", async () =>
  {
    const mine = await openedCashbook(harness, privateCall("person-8"), {
      owner: "ME",
      name: "Dele",
      currency: "BRL",
    });
    expect(
      refusal(
        await call(harness, application, "save_tenant_account", {
          cashbookId: mine.id,
          name: "X",
          kind: "MONEY",
        }, "APPLICATION"),
      ),
    ).toBeDefined();
  });
});
