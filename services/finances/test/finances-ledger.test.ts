import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CurrencyAnswerSchema,
  ExportAnswerSchema,
  InstallmentsAnswerSchema,
  NeedsReminderAnswerSchema,
  OfferAnswerSchema,
  ReceiptAnswerSchema,
  ReceiptContentAnswerSchema,
  SavedBillAnswerSchema,
  SummaryAnswerSchema,
} from "./support/answers.ts";
import {
  call,
  connect,
  groupCall,
  type McpHarness,
  privateCall,
  startHarness,
} from "./support/mcp-harness.ts";
import {
  account,
  balances,
  openedCashbook,
  refusal,
  sentTransaction,
  transaction,
  transactionsOf,
} from "./support/world.ts";

let harness: McpHarness;

beforeAll(async () =>
{
  harness = await startHarness();
});
afterAll(async () =>
{
  await harness.close();
});

const person = privateCall("person-1", { "x-envoy-person-groups": "company" });

describe("criteria 1 and 2: where an expense goes, and when it counts", () =>
{
  it("records \"gastei 50 no almoço com o cartão da empresa\" in the company cashbook only", async () =>
  {
    const mine = await openedCashbook(harness, person, { owner: "ME", name: "Pessoal", currency: "BRL" });
    const company = await openedCashbook(harness, person, {
      owner: "GROUP",
      groupId: "company",
      name: "Empresa",
      currency: "BRL",
    });
    const card = await account(harness, person, company.id, "Cartão da empresa", "DEBT", {
      cardClosingDay: 10,
      cardDueDay: 20,
    });
    const meals = await account(harness, person, company.id, "Alimentação", "EXPENSE");
    await transaction(harness, person, {
      cashbookId: company.id,
      date: "2026-12-23",
      amount: 50,
      fromAccountId: card.id,
      toAccountId: meals.id,
      description: "Almoço",
      status: "RECORDED",
    });
    const after = await balances(harness, person, company.id);
    expect(after.get("Alimentação")).toBe(50);
    expect(after.get("Cartão da empresa")).toBe(50);
    expect([...(await balances(harness, person, mine.id)).values()].every((amount) => amount === 0)).toBe(
      true,
    );
  });

  it("counts a recorded transaction, never a draft, and keeps no balance of its own", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Casa", currency: "BRL" });
    const bank = await account(harness, person, book.id, "Banco", "MONEY");
    const salary = await account(harness, person, book.id, "Salário", "INCOME");
    const draft = await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-12-01",
      amount: 1000,
      status: "DRAFT",
      description: "Entrada sem contas",
    });
    expect((await balances(harness, person, book.id)).get("Banco")).toBe(0);
    const recorded = await transaction(harness, person, {
      transactionId: draft.id,
      cashbookId: book.id,
      date: "2026-12-01",
      amount: 1000,
      fromAccountId: salary.id,
      toAccountId: bank.id,
      status: "RECORDED",
    });
    expect((await balances(harness, person, book.id)).get("Banco")).toBe(1000);
    // Changing the amount changes the balance at once: it is computed from the transactions, never stored.
    await transaction(harness, person, {
      transactionId: recorded.id,
      cashbookId: book.id,
      date: "2026-12-01",
      amount: 1200,
      fromAccountId: salary.id,
      toAccountId: bank.id,
      status: "RECORDED",
    });
    expect((await balances(harness, person, book.id)).get("Banco")).toBe(1200);
    await call(harness, person, "delete_transaction", { transactionId: recorded.id });
    expect((await balances(harness, person, book.id)).get("Banco")).toBe(0);
  });

  it("refuses a transaction that is not a draft and lacks its accounts", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Casa", currency: "BRL" });
    expect(
      refusal(
        await call(harness, person, "save_transaction", {
          cashbookId: book.id,
          date: "2026-12-01",
          amount: 5,
          status: "RECORDED",
        }),
      ),
    ).toBeDefined();
  });
});

describe("criterion 3: installments", () =>
{
  it("turns 10x of 300 into ten scheduled 300 expenses in ten consecutive card bills", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Parcelas", currency: "BRL" });
    const card = await account(harness, person, book.id, "Cartão", "DEBT", {
      cardClosingDay: 10,
      cardDueDay: 20,
    });
    const shop = await account(harness, person, book.id, "Compras", "EXPENSE");
    const answer = InstallmentsAnswerSchema.parse(
      await call(harness, person, "record_installments", {
        cashbookId: book.id,
        cardAccountId: card.id,
        categoryAccountId: shop.id,
        purchaseDate: "2026-11-25",
        installmentAmount: 300,
        count: 10,
        description: "Geladeira",
      }),
    );
    expect(answer.transactions).toHaveLength(10);
    expect(answer.transactions.every(({ amount, status }) => amount === 300 && status === "SCHEDULED")).toBe(
      true,
    );
    // Bought after the November closing: the first bill is December's, due on the 20th, then one for each month.
    expect(answer.transactions.map(({ billDueDate }) => billDueDate)).toEqual([
      "2026-12-20",
      "2027-01-20",
      "2027-02-20",
      "2027-03-20",
      "2027-04-20",
      "2027-05-20",
      "2027-06-20",
      "2027-07-20",
      "2027-08-20",
      "2027-09-20",
    ]);
    // Scheduled, they count in no balance.
    expect([...(await balances(harness, person, book.id)).values()].every((amount) => amount === 0)).toBe(
      true,
    );
  });

  it("refuses installments on something that is not a card with its days", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Parcelas 2", currency: "BRL" });
    const bank = await account(harness, person, book.id, "Banco", "MONEY");
    const shop = await account(harness, person, book.id, "Compras", "EXPENSE");
    expect(
      refusal(
        await call(harness, person, "record_installments", {
          cashbookId: book.id,
          cardAccountId: bank.id,
          categoryAccountId: shop.id,
          purchaseDate: "2026-11-25",
          installmentAmount: 300,
          count: 10,
          description: "Geladeira",
        }),
      ),
    ).toBeDefined();
  });
});

describe("criterion 4: a bill with a due date", () =>
{
  it("is a scheduled expense that needs a Reminder, and a recorded one once paid", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Contas", currency: "BRL" });
    const bank = await account(harness, person, book.id, "Banco", "MONEY");
    const light = await account(harness, person, book.id, "Luz", "EXPENSE");
    const scheduled = SavedBillAnswerSchema
      .parse(
        await call(harness, person, "save_transaction", {
          cashbookId: book.id,
          date: "2026-12-30",
          amount: 180,
          fromAccountId: bank.id,
          toAccountId: light.id,
          description: "Conta de luz",
          status: "SCHEDULED",
        }),
      );
    expect(scheduled.transaction.status).toBe("SCHEDULED");
    expect(scheduled.needsReminder).toBe(true);
    expect((await balances(harness, person, book.id)).get("Luz")).toBe(0);
    const reminded = NeedsReminderAnswerSchema.parse(
      await call(harness, person, "save_transaction", {
        transactionId: scheduled.transaction.id,
        cashbookId: book.id,
        date: "2026-12-30",
        amount: 180,
        fromAccountId: bank.id,
        toAccountId: light.id,
        description: "Conta de luz",
        status: "SCHEDULED",
        reminderId: "reminder-1",
      }),
    );
    expect(reminded.needsReminder).toBe(false);
    await call(harness, person, "pay_bill", {
      transactionId: scheduled.transaction.id,
      paidDate: "2026-12-29",
    });
    const paid = await transactionsOf(harness, person, book.id, { statuses: ["RECORDED"] });
    expect(paid.map(({ description, date }) => [description, date])).toEqual([[
      "Conta de luz",
      "2026-12-29",
    ]]);
    expect((await balances(harness, person, book.id)).get("Luz")).toBe(180);
    expect(
      refusal(
        await call(harness, person, "pay_bill", {
          transactionId: scheduled.transaction.id,
          paidDate: "2026-12-29",
        }),
      ),
    )
      .toBeDefined();
  });
});

describe("criterion 5: a receipt", () =>
{
  it("keeps the photo with what was read from it, for as long as the transaction lives", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Recibos", currency: "BRL" });
    const bank = await account(harness, person, book.id, "Banco", "MONEY");
    const food = await account(harness, person, book.id, "Mercado", "EXPENSE");
    const spent = await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-12-20",
      amount: 87.35,
      fromAccountId: bank.id,
      toAccountId: food.id,
      description: "Mercado Central",
      status: "RECORDED",
    });
    const photo = Buffer.from("not-really-a-jpeg");
    const attached = ReceiptAnswerSchema.parse(
      await call(harness, person, "attach_receipt", {
        transactionId: spent.id,
        fileName: "nota.jpg",
        contentType: "image/jpeg",
        contentBase64: photo.toString("base64"),
        readAmount: 87.35,
        readDate: "2026-12-20",
        readMerchant: "Mercado Central",
      }),
    );
    expect(attached.receipt).toMatchObject({
      readAmount: 87.35,
      readDate: "2026-12-20",
      readMerchant: "Mercado Central",
    });
    const kept = ReceiptContentAnswerSchema.parse(
      await call(harness, person, "get_receipt", { receiptId: attached.receipt.id }),
    );
    expect(Buffer.from(kept.contentBase64, "base64").equals(photo)).toBe(true);
    // Someone who does not open the cashbook neither reads the receipt nor attaches one.
    expect(
      refusal(
        await call(harness, privateCall("person-2"), "get_receipt", { receiptId: attached.receipt.id }),
      ),
    )
      .toBeDefined();
    expect(
      refusal(
        await call(harness, privateCall("person-2"), "attach_receipt", {
          transactionId: spent.id,
          fileName: "x.jpg",
          contentType: "image/jpeg",
          contentBase64: photo.toString("base64"),
        }),
      ),
    ).toBeDefined();
    // The copy goes with the transaction.
    await call(harness, person, "delete_transaction", { transactionId: spent.id });
    expect(refusal(await call(harness, person, "get_receipt", { receiptId: attached.receipt.id })))
      .toBeDefined();
  });
});

describe("criterion 6: one currency in each cashbook", () =>
{
  it("keeps dollars in a dollar cashbook, and no total mixes currencies", async () =>
  {
    const reais = await openedCashbook(harness, person, { owner: "ME", name: "Reais", currency: "BRL" });
    const dollars = await openedCashbook(harness, person, { owner: "ME", name: "Paraguai", currency: "USD" });
    const reaisBank = await account(harness, person, reais.id, "Banco", "MONEY");
    const exchange = await account(harness, person, reais.id, "Câmbio", "EXPENSE");
    const dollarsCash = await account(harness, person, dollars.id, "Dinheiro", "MONEY");
    const dollarsIn = await account(harness, person, dollars.id, "Câmbio", "INCOME");
    const shopping = await account(harness, person, dollars.id, "Compras", "EXPENSE");
    // Money changed leaves one cashbook and enters the other.
    await transaction(harness, person, {
      cashbookId: reais.id,
      date: "2026-12-01",
      amount: 600,
      fromAccountId: reaisBank.id,
      toAccountId: exchange.id,
      status: "RECORDED",
    });
    await transaction(harness, person, {
      cashbookId: dollars.id,
      date: "2026-12-01",
      amount: 100,
      fromAccountId: dollarsIn.id,
      toAccountId: dollarsCash.id,
      status: "RECORDED",
    });
    await transaction(harness, person, {
      cashbookId: dollars.id,
      date: "2026-12-02",
      amount: 40,
      fromAccountId: dollarsCash.id,
      toAccountId: shopping.id,
      description: "Eletrônicos",
      status: "RECORDED",
    });
    const inDollars = CurrencyAnswerSchema.parse(
      await call(harness, person, "get_balances", { cashbookId: dollars.id }),
    );
    expect(inDollars.currency).toBe("USD");
    expect((await balances(harness, person, dollars.id)).get("Dinheiro")).toBe(60);
    expect((await balances(harness, person, reais.id)).get("Banco")).toBe(-600);
    // A transaction never names an account of another cashbook, so it cannot mix currencies.
    expect(
      refusal(
        await call(harness, person, "save_transaction", {
          cashbookId: dollars.id,
          date: "2026-12-03",
          amount: 5,
          fromAccountId: reaisBank.id,
          toAccountId: shopping.id,
          status: "RECORDED",
        }),
      ),
    ).toBeDefined();
  });
});

describe("criterion 7: summaries and questions", () =>
{
  async function november(name: string)
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name, currency: "BRL" });
    const bank = await account(harness, person, book.id, "Banco", "MONEY");
    const salary = await account(harness, person, book.id, "Salário", "INCOME");
    const car = await account(harness, person, book.id, "Carro", "EXPENSE");
    const fuel = await account(harness, person, book.id, "Combustível", "EXPENSE", {
      parentAccountId: car.id,
    });
    const market = await account(harness, person, book.id, "Mercado", "EXPENSE");
    const spend = (date: string, amount: number, to: string) =>
      transaction(harness, person, {
        cashbookId: book.id,
        date,
        amount,
        fromAccountId: bank.id,
        toAccountId: to,
        status: "RECORDED",
      });
    await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-11-05",
      amount: 5000,
      fromAccountId: salary.id,
      toAccountId: bank.id,
      status: "RECORDED",
    });
    await spend("2026-11-10", 200, fuel.id);
    await spend("2026-11-11", 100, car.id);
    await spend("2026-11-12", 800, market.id);
    await spend("2026-12-02", 150, market.id);
    return book;
  }

  it("answers about any period from the transactions", async () =>
  {
    const book = await november("Resumo A");
    expect(
      (await balances(harness, person, book.id, { from: "2026-11-01", to: "2026-11-30" })).get("Mercado"),
    ).toBe(800);
    expect((await balances(harness, person, book.id)).get("Mercado")).toBe(950);
    expect((await balances(harness, person, book.id)).get("Banco")).toBe(5000 - 200 - 100 - 800 - 150);
  });

  it("sums income and expenses by category for the month, a subcategory in its category", async () =>
  {
    const book = await november("Resumo B");
    const summary = SummaryAnswerSchema.parse(
      await call(harness, person, "get_monthly_summary", { cashbookId: book.id, month: "2026-11" }),
    );
    expect(summary.income.map(({ category, total }) => [category.name, total])).toEqual([["Salário", 5000]]);
    const car = summary.expenses.find(({ category }) => category.name === "Carro");
    expect(car?.total).toBe(300);
    expect(car?.subcategories.map(({ category, total }) => [category.name, total])).toEqual([[
      "Combustível",
      200,
    ]]);
    expect(summary.expenses.find(({ category }) => category.name === "Mercado")?.total).toBe(800);
  });

  it("offers the summary once, at the end of the first month with transactions", async () =>
  {
    const book = await november("Resumo C");
    const offer = async () =>
      OfferAnswerSchema.parse(
        await call(harness, person, "offer_monthly_summary", { cashbookId: book.id }),
      );
    harness.now = new Date("2026-11-20T12:00:00Z");
    expect((await offer()).offered).toBe(false);
    harness.now = new Date("2026-11-30T12:00:00Z");
    expect(await offer()).toEqual({ offered: true, month: "2026-11" });
    expect((await offer()).offered).toBe(false);
    harness.now = new Date("2026-12-24T12:00:00Z");
    expect((await offer()).offered).toBe(false);
    // It can always be asked for.
    expect(
      refusal(await call(harness, person, "get_monthly_summary", { cashbookId: book.id, month: "2026-11" })),
    )
      .toBeUndefined();
  });

  it("offers nothing to a cashbook with no transactions", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Vazio", currency: "BRL" });
    const answer = OfferAnswerSchema.parse(
      await call(harness, person, "offer_monthly_summary", { cashbookId: book.id }),
    );
    expect(answer.offered).toBe(false);
  });
});

describe("criterion 8: the export", () =>
{
  it("returns every transaction of the cashbook in the period with its receipts, as a spreadsheet", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Reembolso", currency: "BRL" });
    const bank = await account(harness, person, book.id, "Banco", "MONEY");
    const travel = await account(harness, person, book.id, "Viagem", "EXPENSE");
    const trips = await account(harness, person, book.id, "Táxi", "EXPENSE", { parentAccountId: travel.id });
    const taxi = await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-11-10",
      amount: 32.5,
      fromAccountId: bank.id,
      toAccountId: trips.id,
      description: "=cmd|' /C calc'!A0",
      status: "RECORDED",
    });
    await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-11-20",
      amount: 10,
      fromAccountId: bank.id,
      toAccountId: travel.id,
      description: "Almoço, com vírgula",
      status: "RECORDED",
    });
    await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-12-05",
      amount: 99,
      fromAccountId: bank.id,
      toAccountId: travel.id,
      description: "Fora do período",
      status: "RECORDED",
    });
    await call(harness, person, "attach_receipt", {
      transactionId: taxi.id,
      fileName: "taxi.jpg",
      contentType: "image/jpeg",
      contentBase64: Buffer.from("x").toString("base64"),
    });
    const exported = ExportAnswerSchema.parse(
      await call(harness, person, "export_cashbook", {
        cashbookId: book.id,
        from: "2026-11-01",
        to: "2026-11-30",
      }),
    );
    expect(exported.transactionCount).toBe(2);
    expect(exported.receipts.map(({ fileName }) => fileName)).toEqual(["taxi.jpg"]);
    const rows = exported.spreadsheet.split("\n");
    expect(rows).toHaveLength(3);
    expect(exported.spreadsheet).toContain("Viagem › Táxi");
    expect(exported.spreadsheet).toContain("taxi.jpg");
    expect(exported.spreadsheet).toContain("\"Almoço, com vírgula\"");
    // A cell a spreadsheet would read as a formula stays text.
    expect(exported.spreadsheet).toContain("'=cmd");
    expect(exported.spreadsheet).not.toContain("Fora do período");
  });
});

describe("criterion 9: no accounting terms", () =>
{
  const terms = /\b(debit|credit|asset|liability|d[ée]bito|cr[ée]dito|ativo|passivo)\b/iu;

  it("shows none in what the model reads of the tools", async () =>
  {
    for (const caller of [person, groupCall("person-1", "company")])
    {
      const client = await connect(harness, caller);
      try
      {
        for (const tool of (await client.listTools()).tools)
        {
          expect(
            `${tool.name} ${tool.description ?? ""} ${JSON.stringify(tool.inputSchema)} ${
              JSON.stringify(tool.outputSchema)
            }`,
          )
            .not.toMatch(terms);
        }
      }
      finally
      {
        await client.close();
      }
    }
  });

  it("shows none in what the tools answer", async () =>
  {
    const book = await openedCashbook(harness, person, { owner: "ME", name: "Termos", currency: "BRL" });
    const bank = await account(harness, person, book.id, "Banco", "MONEY");
    const food = await account(harness, person, book.id, "Mercado", "EXPENSE");
    await transaction(harness, person, {
      cashbookId: book.id,
      date: "2026-12-01",
      amount: 5,
      fromAccountId: bank.id,
      toAccountId: food.id,
      status: "RECORDED",
    });
    for (
      const answer of [
        await call(harness, person, "list_cashbooks", {}),
        await call(harness, person, "get_balances", { cashbookId: book.id }),
        await call(harness, person, "get_monthly_summary", { cashbookId: book.id, month: "2026-12" }),
        await call(harness, person, "get_balances", { cashbookId: "00000000-0000-4000-8000-000000000000" }),
        sentTransaction({ transaction: (await transactionsOf(harness, person, book.id))[0] }).transaction,
      ]
    )
    {
      expect(JSON.stringify(answer)).not.toMatch(terms);
    }
  });
});
