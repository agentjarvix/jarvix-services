import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AgentAccountAnswerSchema,
  AgentCashbookAnswerSchema,
  ChangedCategoryAnswerSchema,
  RefusalAnswerSchema,
} from "./support/answers.ts";
import {
  call,
  type McpHarness,
  otherPlatform,
  platform,
  privateCall,
  startHarness,
} from "./support/mcp-harness.ts";
import { account, balances, cashbooksOf, refusal, sentTransaction, transactionsOf } from "./support/world.ts";

let harness: McpHarness;
const manager = privateCall("manager", { "x-jarvix-agent-access": "true" });

beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

async function agentWorld(name: string)
{
  const book = AgentCashbookAnswerSchema.parse(
    await call(harness, platform, "save_agent_cashbook", { name, currency: "BRL" }, "PLATFORM"),
  ).cashbook;
  const accountOf = async (accountName: string, kind: string) =>
    AgentAccountAnswerSchema.parse(
      await call(harness, platform, "save_agent_account", {
        cashbookId: book.id,
        name: accountName,
        kind,
      }, "PLATFORM"),
    ).account.id;
  return {
    book,
    bank: await accountOf("Banco", "MONEY"),
    fees: await accountOf("Mensalidades", "INCOME"),
    other: await accountOf("Avulsas", "INCOME"),
  };
}

function send(
  world: Awaited<ReturnType<typeof agentWorld>>,
  externalId: string,
  date: string,
  amount: number,
)
{
  return call(harness, platform, "send_transaction", {
    externalId,
    cashbookId: world.book.id,
    date,
    amount,
    fromAccountId: world.fees,
    toAccountId: world.bank,
    description: "Mensalidade",
  }, "PLATFORM");
}

describe("criterion 14: the same payment sent twice is one transaction", () =>
{
  it("keeps the first and tells that the second created nothing", async () =>
  {
    const world = await agentWorld("Academia 14");
    const first = sentTransaction(await send(world, "pay-1", "2026-11-05", 120));
    const second = sentTransaction(await send(world, "pay-1", "2026-11-05", 120));
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.transaction.id).toBe(first.transaction.id);
    expect(await transactionsOf(harness, manager, world.book.id)).toHaveLength(1);
    expect((await balances(harness, manager, world.book.id)).get("Banco")).toBe(120);
  });

  it("sends at once without duplicating", async () =>
  {
    const world = await agentWorld("Academia 14b");
    await Promise.all([send(world, "pay-2", "2026-11-05", 50), send(world, "pay-2", "2026-11-05", 50)]);
    expect(await transactionsOf(harness, manager, world.book.id)).toHaveLength(1);
  });

  it("keeps one platform's payment ids apart from another's", async () =>
  {
    const world = await agentWorld("Academia 14c");
    await send(world, "pay-3", "2026-11-05", 10);
    const other = RefusalAnswerSchema.parse(
      await call(
        harness,
        otherPlatform,
        "send_transaction",
        {
          externalId: "pay-3",
          cashbookId: world.book.id,
          date: "2026-11-05",
          amount: 10,
          fromAccountId: world.fees,
          toAccountId: world.bank,
        },
        "PLATFORM",
      ),
    );
    expect(other.refused).toBeDefined();
  });
});

describe("criterion 15: a payment undone, and a refund", () =>
{
  it("leaves every balance as if the cancelled payment had never come in", async () =>
  {
    const world = await agentWorld("Academia 15");
    await send(world, "pay-a", "2026-11-05", 120);
    await send(world, "pay-b", "2026-11-06", 80);
    await call(harness, platform, "cancel_transaction", { externalId: "pay-a" }, "PLATFORM");
    // Cancelling again changes nothing.
    await call(harness, platform, "cancel_transaction", { externalId: "pay-a" }, "PLATFORM");
    const after = await balances(harness, manager, world.book.id);
    expect(after.get("Banco")).toBe(80);
    expect(after.get("Mensalidades")).toBe(80);
    expect(await transactionsOf(harness, manager, world.book.id, { statuses: ["CANCELLED"] })).toHaveLength(
      1,
    );
  });

  it("leaves November's total as it was when part of a November payment is refunded in December", async () =>
  {
    const world = await agentWorld("Academia 15b");
    await send(world, "pay-n", "2026-11-20", 100);
    const november = { from: "2026-11-01", to: "2026-11-30" };
    const december = { from: "2026-12-01", to: "2026-12-31" };
    expect((await balances(harness, manager, world.book.id, november)).get("Mensalidades")).toBe(100);
    const refund = sentTransaction(
      await call(harness, platform, "refund_transaction", {
        originalExternalId: "pay-n",
        externalId: "refund-n",
        date: "2026-12-10",
        amount: 30,
      }, "PLATFORM"),
    );
    expect(refund.transaction.refundOfId).not.toBeNull();
    expect(refund.transaction.date).toBe("2026-12-10");
    expect((await balances(harness, manager, world.book.id, november)).get("Mensalidades")).toBe(100);
    const inDecember = await balances(harness, manager, world.book.id, december);
    // The returned amount is December's: it came back out of the bank.
    expect(inDecember.get("Banco")).toBe(-30);
    expect(inDecember.get("Mensalidades")).toBe(-30);
    const original = (await transactionsOf(harness, manager, world.book.id)).find(({ externalId }) =>
      externalId === "pay-n"
    );
    expect(original?.amount).toBe(100);
    expect(original?.status).toBe("RECORDED");
    // The same refund sent again is one; no more than what was not given back is returned.
    expect(
      sentTransaction(
        await call(harness, platform, "refund_transaction", {
          originalExternalId: "pay-n",
          externalId: "refund-n",
          date: "2026-12-10",
          amount: 30,
        }, "PLATFORM"),
      ).created,
    ).toBe(false);
    expect(refusal(
      await call(harness, platform, "refund_transaction", {
        originalExternalId: "pay-n",
        externalId: "refund-m",
        date: "2026-12-11",
        amount: 80,
      }, "PLATFORM"),
    )).toBeDefined();
    expect((await balances(harness, manager, world.book.id)).get("Banco")).toBe(70);
  });
});

describe("criterion 15, the sum rule: refunds together never exceed the payment", () =>
{
  const refund = (externalId: string, amount: number) =>
    call(harness, platform, "refund_transaction", {
      originalExternalId: "pay-s",
      externalId,
      date: "2026-12-10",
      amount,
    }, "PLATFORM");

  it("refuses the refund that, with the ones before it, would give back more than was paid", async () =>
  {
    const world = await agentWorld("Academia soma");
    await send(world, "pay-s", "2026-11-20", 100);
    expect(refusal(await refund("r1", 60))).toBeUndefined();
    expect(refusal(await refund("r2", 50))).toBeDefined();
    expect(refusal(await refund("r3", 40))).toBeUndefined();
    expect(refusal(await refund("r4", 1))).toBeDefined();
    expect((await balances(harness, manager, world.book.id)).get("Banco")).toBe(0);
  });

  it("refuses lowering what the platform sent below what was already given back", async () =>
  {
    const world = await agentWorld("Academia soma 2");
    await send(world, "pay-s2", "2026-11-20", 100);
    await call(harness, platform, "refund_transaction", {
      originalExternalId: "pay-s2",
      externalId: "r-s2",
      date: "2026-12-10",
      amount: 60,
    }, "PLATFORM");
    expect(
      refusal(
        await call(
          harness,
          platform,
          "change_sent_transaction",
          { externalId: "pay-s2", amount: 50 },
          "PLATFORM",
        ),
      ),
    ).toBeDefined();
    expect(
      refusal(
        await call(
          harness,
          platform,
          "change_sent_transaction",
          { externalId: "pay-s2", amount: 60 },
          "PLATFORM",
        ),
      ),
    ).toBeUndefined();
  });
});

describe("criterion 16: a person changes only the category of what the platform sent", () =>
{
  it("changes the category, and is refused when changing its amount, date or anything else", async () =>
  {
    const world = await agentWorld("Academia 16");
    const sent = sentTransaction(await send(world, "pay-c", "2026-11-05", 120)).transaction;
    const changed = ChangedCategoryAnswerSchema.parse(
      await call(harness, manager, "change_transaction_category", {
        transactionId: sent.id,
        categoryAccountId: world.other,
      }),
    );
    expect(changed.transaction).toMatchObject({ fromAccountId: world.other, amount: 120 });
    for (const change of [{ amount: 1 }, { date: "2026-11-06" }])
    {
      expect(
        refusal(
          await call(harness, manager, "save_transaction", {
            transactionId: sent.id,
            cashbookId: world.book.id,
            date: "2026-11-05",
            amount: 120,
            fromAccountId: world.other,
            toAccountId: world.bank,
            status: "RECORDED",
            ...change,
          }),
        ),
      ).toBeDefined();
    }
    expect(refusal(await call(harness, manager, "delete_transaction", { transactionId: sent.id })))
      .toBeDefined();
    expect(refusal(
      await call(harness, manager, "change_transaction_category", {
        transactionId: sent.id,
        categoryAccountId: world.bank,
      }),
    )).toBeDefined();
    const kept = (await transactionsOf(harness, manager, world.book.id))[0];
    expect(kept).toMatchObject({ amount: 120, date: "2026-11-05" });
    // The platform changes them.
    await call(harness, platform, "change_sent_transaction", {
      externalId: "pay-c",
      amount: 130,
      date: "2026-11-06",
    }, "PLATFORM");
    expect((await transactionsOf(harness, manager, world.book.id))[0]).toMatchObject({
      amount: 130,
      date: "2026-11-06",
    });
  });

  it("is not changed by someone who does not open the agent's cashbook", async () =>
  {
    const world = await agentWorld("Academia 16b");
    const sent = sentTransaction(await send(world, "pay-d", "2026-11-05", 120)).transaction;
    expect(
      refusal(
        await call(harness, privateCall("front-desk"), "change_transaction_category", {
          transactionId: sent.id,
          categoryAccountId: world.other,
        }),
      ),
    ).toBeDefined();
    expect(await cashbooksOf(harness, privateCall("front-desk"))).toEqual([]);
    expect(refusal(await call(harness, manager, "list_cashbooks", {}))).toBeUndefined();
  });

  it("lets a person add a category of the agent's cashbook, not an account of the platform's id", async () =>
  {
    const world = await agentWorld("Academia 16c");
    const extra = await account(harness, manager, world.book.id, "Eventos", "INCOME");
    expect(extra.name).toBe("Eventos");
  });
});
