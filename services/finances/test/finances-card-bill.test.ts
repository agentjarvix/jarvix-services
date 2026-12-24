import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CardBillPlanAnswerSchema, ConfirmedBillAnswerSchema } from "./support/answers.ts";
import { call, type McpHarness, privateCall, startHarness } from "./support/mcp-harness.ts";
import { account, balances, openedCashbook, refusal, transaction, transactionsOf } from "./support/world.ts";

let harness: McpHarness;
const person = privateCall("person-1");

beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

function categorized<Purchase extends object>(purchases: readonly Purchase[], categoryAccountId: string)
{
  return purchases.map((purchase) => ({ ...purchase, categoryAccountId }));
}

async function cardWorld(name: string)
{
  const book = await openedCashbook(harness, person, { owner: "ME", name, currency: "BRL" });
  const card = await account(harness, person, book.id, "Cartão", "DEBT", {
    cardClosingDay: 10,
    cardDueDay: 20,
  });
  const market = await account(harness, person, book.id, "Mercado", "EXPENSE");
  const shop = await account(harness, person, book.id, "Compras", "EXPENSE");
  return { book, card, market, shop };
}

const bill = {
  billDueDate: "2026-12-20",
  purchases: [
    { date: "2026-11-12", amount: 80, description: "Mercado Central" },
    { date: "2026-11-15", amount: 300, description: "Geladeira" },
    { date: "2026-11-20", amount: 45.9, description: "Farmácia" },
  ],
};

describe("criterion 11: the card bill in PDF", () =>
{
  it("shows the total and plans nothing into the cashbook", async () =>
  {
    const { book, card } = await cardWorld("Fatura plano");
    const plan = CardBillPlanAnswerSchema.parse(
      await call(harness, person, "plan_card_bill", { cashbookId: book.id, cardAccountId: card.id, ...bill }),
    );
    expect(plan.total).toBe(425.9);
    expect(plan.purchases.map(({ match }) => match)).toEqual(["NEW", "NEW", "NEW"]);
    expect(await transactionsOf(harness, person, book.id)).toEqual([]);
  });

  it("changes nothing without the OK, and records every purchase with it", async () =>
  {
    const { book, card, market } = await cardWorld("Fatura ok");
    const input = { cashbookId: book.id, cardAccountId: card.id, ...bill, approvedTotal: 425.9 };
    await call(harness, person, "confirm_card_bill", {
      ...input,
      purchases: categorized(input.purchases, market.id),
      ok: false,
    });
    expect(await transactionsOf(harness, person, book.id)).toEqual([]);
    const confirmed = ConfirmedBillAnswerSchema.parse(
      await call(harness, person, "confirm_card_bill", {
        ...input,
        purchases: categorized(input.purchases, market.id),
        ok: true,
      }),
    );
    expect(confirmed.transactions).toHaveLength(3);
    const found = await transactionsOf(harness, person, book.id);
    expect(found.map(({ amount }) => amount).sort((a, b) => a - b)).toEqual([45.9, 80, 300]);
    expect(found.every(({ status, fromAccountId }) => status === "RECORDED" && fromAccountId === card.id))
      .toBe(true);
    expect((await balances(harness, person, book.id)).get("Cartão")).toBe(425.9);
  });

  it("brings a refund of the bill in as a negative line, so the total is the one in the PDF", async () =>
  {
    const { book, card, market } = await cardWorld("Fatura estorno");
    const input = {
      cashbookId: book.id,
      cardAccountId: card.id,
      billDueDate: "2026-12-20",
      purchases: [
        { date: "2026-11-12", amount: 100, description: "Mercado Central" },
        { date: "2026-11-14", amount: -30, description: "Estorno Mercado Central" },
      ],
    };
    const plan = CardBillPlanAnswerSchema.parse(await call(harness, person, "plan_card_bill", input));
    expect(plan.total).toBe(70);
    await call(harness, person, "confirm_card_bill", {
      ...input,
      purchases: categorized(input.purchases, market.id),
      approvedTotal: 70,
      ok: true,
    });
    // The card owes what the bill shows.
    expect((await balances(harness, person, book.id)).get("Cartão")).toBe(70);
    const found = await transactionsOf(harness, person, book.id);
    expect(found.map(({ amount }) => amount).sort((a, b) => a - b)).toEqual([30, 100]);
    expect(found.find(({ amount }) => amount === 30)?.toAccountId).toBe(card.id);
    // The same bill again finds both told, and adds nothing.
    const again = CardBillPlanAnswerSchema.parse(await call(harness, person, "plan_card_bill", input));
    expect(again.purchases.map(({ match }) => match)).toEqual(["TOLD", "TOLD"]);
  });

  it("refuses a total other than the one the person saw", async () =>
  {
    const { book, card, market } = await cardWorld("Fatura total");
    expect(
      refusal(
        await call(harness, person, "confirm_card_bill", {
          cashbookId: book.id,
          cardAccountId: card.id,
          ...bill,
          purchases: categorized(bill.purchases, market.id),
          approvedTotal: 400,
          ok: true,
        }),
      ),
    ).toBeDefined();
    expect(await transactionsOf(harness, person, book.id)).toEqual([]);
  });
});

describe("criterion 17: each line of the bill in its own category", () =>
{
  it("puts a market, a pharmacy and a gas station each in its category, and a refund lowers the total", async () =>
  {
    const { book, card, market } = await cardWorld("Fatura categorias");
    const pharmacy = await account(harness, person, book.id, "Saúde", "EXPENSE");
    const gas = await account(harness, person, book.id, "Combustível", "EXPENSE");
    const purchases = [
      { date: "2026-11-12", amount: 80, description: "Mercado Central", categoryAccountId: market.id },
      { date: "2026-11-13", amount: 45.9, description: "Farmácia", categoryAccountId: pharmacy.id },
      { date: "2026-11-14", amount: 200, description: "Posto", categoryAccountId: gas.id },
      { date: "2026-11-15", amount: -20, description: "Estorno Mercado", categoryAccountId: market.id },
    ];
    const input = { cashbookId: book.id, cardAccountId: card.id, billDueDate: "2026-12-20", purchases };
    const lines = purchases.map(({ date, amount, description }) => ({ date, amount, description }));
    expect(
      CardBillPlanAnswerSchema.parse(
        await call(harness, person, "plan_card_bill", { ...input, purchases: lines }),
      )
        .total,
    ).toBe(305.9);
    await call(harness, person, "confirm_card_bill", { ...input, approvedTotal: 305.9, ok: true });
    const after = await balances(harness, person, book.id);
    expect(after.get("Mercado")).toBe(60);
    expect(after.get("Saúde")).toBe(45.9);
    expect(after.get("Combustível")).toBe(200);
    expect(after.get("Cartão")).toBe(305.9);
  });

  it("refuses to record a line that enters without a category, and records nothing", async () =>
  {
    const { book, card, market } = await cardWorld("Fatura sem categoria");
    const input = {
      cashbookId: book.id,
      cardAccountId: card.id,
      billDueDate: "2026-12-20",
      purchases: [
        { date: "2026-11-12", amount: 80, description: "Mercado Central", categoryAccountId: market.id },
        { date: "2026-11-13", amount: 45.9, description: "Farmácia" },
      ],
      approvedTotal: 125.9,
      ok: true,
    };
    expect(refusal(await call(harness, person, "confirm_card_bill", input))).toContain("1");
    expect(await transactionsOf(harness, person, book.id)).toEqual([]);
    // An income category is no category of a purchase.
    const salary = await account(harness, person, book.id, "Salário", "INCOME");
    expect(
      refusal(
        await call(harness, person, "confirm_card_bill", {
          ...input,
          purchases: categorized(input.purchases, salary.id),
        }),
      ),
    ).toBeDefined();
  });
});

describe("criterion 12: purchases already told and installments already scheduled", () =>
{
  it("adds neither again, and the scheduled installment becomes a recorded expense", async () =>
  {
    const { book, card, market, shop } = await cardWorld("Fatura repetida");
    const told = await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-11-12",
      amount: 80,
      fromAccountId: card.id,
      toAccountId: market.id,
      description: "Mercado Central",
      status: "RECORDED",
    });
    await call(harness, person, "record_installments", {
      cashbookId: book.id,
      cardAccountId: card.id,
      categoryAccountId: shop.id,
      purchaseDate: "2026-11-15",
      installmentAmount: 300,
      count: 3,
      description: "Geladeira",
    });
    const input = { cashbookId: book.id, cardAccountId: card.id, ...bill };
    const plan = CardBillPlanAnswerSchema.parse(await call(harness, person, "plan_card_bill", input));
    expect(plan.purchases.map(({ match }) => match)).toEqual(["TOLD", "INSTALLMENT", "NEW"]);
    expect(plan.purchases[0]?.transactionId).toBe(told.id);
    const confirmed = ConfirmedBillAnswerSchema
      .parse(
        await call(harness, person, "confirm_card_bill", {
          ...input,
          purchases: categorized(input.purchases, market.id),
          approvedTotal: 425.9,
          ok: true,
        }),
      );
    // One scheduled installment recorded and one new purchase; the told one is not added again.
    expect(confirmed.transactions.map(({ description }) => description).sort()).toEqual([
      "Farmácia",
      "Geladeira (1/3)",
    ]);
    const recorded = await transactionsOf(harness, person, book.id, { statuses: ["RECORDED"] });
    expect(recorded).toHaveLength(3);
    expect(recorded.filter(({ description }) => description === "Mercado Central")).toHaveLength(1);
    expect(await transactionsOf(harness, person, book.id, { statuses: ["SCHEDULED"] })).toHaveLength(2);
    // The same bill again adds nothing.
    const again = CardBillPlanAnswerSchema.parse(await call(harness, person, "plan_card_bill", input));
    expect(again.purchases.map(({ match }) => match)).toEqual(["TOLD", "TOLD", "TOLD"]);
  });

  it("finds an installment scheduled for the bill before or after, and moves it to the bill of the PDF", async () =>
  {
    // Closing on the 10th, bought on the closing day: the service puts the first installment in the bill that closes
    // that day (due 2026-11-20) and the second in the next (due 2026-12-20). The bank charged the second one one bill
    // later, in the PDF due 2027-01-20.
    const { book, card, shop, market } = await cardWorld("Fatura vizinha");
    await call(harness, person, "record_installments", {
      cashbookId: book.id,
      cardAccountId: card.id,
      categoryAccountId: shop.id,
      purchaseDate: "2026-11-10",
      installmentAmount: 300,
      count: 2,
      description: "Geladeira",
    });
    const scheduled = await transactionsOf(harness, person, book.id, { statuses: ["SCHEDULED"] });
    expect(scheduled.map(({ billDueDate }) => billDueDate).sort()).toEqual(["2026-11-20", "2026-12-20"]);
    const input = {
      cashbookId: book.id,
      cardAccountId: card.id,
      billDueDate: "2027-01-20",
      purchases: [{ date: "2026-12-10", amount: 300, description: "Geladeira" }],
    };
    const plan = CardBillPlanAnswerSchema.parse(await call(harness, person, "plan_card_bill", input));
    expect(plan.purchases.map(({ match }) => match)).toEqual(["INSTALLMENT"]);
    await call(harness, person, "confirm_card_bill", {
      ...input,
      purchases: categorized(input.purchases, market.id),
      approvedTotal: 300,
      ok: true,
    });
    // The installment became a recorded expense, in the bill of the PDF; nothing entered as new.
    const recorded = await transactionsOf(harness, person, book.id, { statuses: ["RECORDED"] });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.billDueDate).toBe("2027-01-20");
    expect(await transactionsOf(harness, person, book.id, { statuses: ["SCHEDULED"] })).toHaveLength(1);
    // The same bill again finds it told, and adds nothing.
    const again = CardBillPlanAnswerSchema.parse(await call(harness, person, "plan_card_bill", input));
    expect(again.purchases.map(({ match }) => match)).toEqual(["TOLD"]);
  });

  it("asks when it is unclear whether two purchases are the same, and keeps the person's answer", async () =>
  {
    const { book, card, market } = await cardWorld("Fatura dúvida");
    const maybe = await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-11-12",
      amount: 80,
      fromAccountId: card.id,
      toAccountId: market.id,
      description: "Feira",
      status: "RECORDED",
    });
    const one = {
      cashbookId: book.id,
      cardAccountId: card.id,
      billDueDate: "2026-12-20",
      purchases: [
        { date: "2026-11-12", amount: 80, description: "Mercado Central" },
      ],
    };
    const plan = CardBillPlanAnswerSchema.parse(await call(harness, person, "plan_card_bill", one));
    expect(plan.purchases[0]?.match).toBe("UNCLEAR");
    expect(plan.unclear).toEqual([0]);
    expect(plan.purchases[0]?.candidateIds).toEqual([maybe.id]);
    // Not answered: nothing is recorded.
    expect(
      refusal(
        await call(harness, person, "confirm_card_bill", {
          ...one,
          purchases: categorized(one.purchases, market.id),
          approvedTotal: 80,
          ok: true,
        }),
      ),
    )
      .toBeDefined();
    // The same purchase: it does not enter twice.
    await call(harness, person, "confirm_card_bill", {
      ...one,
      purchases: categorized(one.purchases, market.id),
      approvedTotal: 80,
      ok: true,
      answers: [{ index: 0, sameAsTransactionId: maybe.id }],
    });
    expect(await transactionsOf(harness, person, book.id)).toHaveLength(1);
    // Another purchase: it enters.
    await call(harness, person, "confirm_card_bill", {
      ...one,
      purchases: categorized(one.purchases, market.id),
      approvedTotal: 80,
      ok: true,
      answers: [{ index: 0, sameAsTransactionId: null }],
    });
    expect(await transactionsOf(harness, person, book.id)).toHaveLength(2);
  });

  it("is not reached by someone who does not open the cashbook", async () =>
  {
    const { book, card } = await cardWorld("Fatura alheia");
    expect(
      refusal(
        await call(harness, privateCall("person-2"), "plan_card_bill", {
          cashbookId: book.id,
          cardAccountId: card.id,
          ...bill,
        }),
      ),
    ).toBeDefined();
  });
});
