import { expect, it } from "vitest";
import { cashbookAudience } from "../src/domain/services/finance/cashbook-audience.ts";
import { transactionsCsv } from "../src/domain/services/finance/export-csv.ts";
import { FinanceOperations } from "../src/domain/services/finance/finance-operations.ts";
import { InMemoryFinances } from "./support/in-memory-finances.ts";

/** Receipts and the export are kept at the domain: no tool offers them to the model until files move by reference. */
async function world()
{
  const store = new InMemoryFinances();
  const operations = new FinanceOperations(store, () => new Date("2026-12-24T12:00:00Z"));
  const caller = { applicationId: "app", tenantId: "t", personId: "p1", tenantCashbookAllowed: false };
  const audience = cashbookAudience(caller);
  const stranger = cashbookAudience({ ...caller, personId: "p2" });
  if (audience === null || stranger === null) throw new Error("no audience");
  const cashbook = await operations.saveCashbook(audience, {
    ownerKind: "PERSON",
    name: "Casa",
    currency: "BRL",
  });
  if (!cashbook.ok) throw new Error(cashbook.refused);
  const accounts = async (name: string, kind: "MONEY" | "EXPENSE", parentAccountId?: string) =>
  {
    const saved = await operations.saveAccount(audience, {
      cashbookId: cashbook.value.id,
      name,
      kind,
      ...(parentAccountId === undefined ? {} : { parentAccountId }),
    });
    if (!saved.ok) throw new Error(saved.refused);
    return saved.value;
  };
  const bank = await accounts("Banco", "MONEY");
  const travel = await accounts("Viagem", "EXPENSE");
  const taxi = await accounts("Táxi", "EXPENSE", travel.id);
  const spend = async (date: string, amount: number, to: string, description: string) =>
  {
    const saved = await operations.saveTransaction(audience, {
      cashbookId: cashbook.value.id,
      date,
      amountCents: amount,
      fromAccountId: bank.id,
      toAccountId: to,
      description,
      tags: [],
      status: "RECORDED",
    });
    if (!saved.ok) throw new Error(saved.refused);
    return saved.value.transaction;
  };
  return { operations, audience, stranger, cashbook: cashbook.value, taxi, travel, spend };
}

it("criterion 5, at the domain: keeps a receipt with what was read, for a person who opens the cashbook, until the transaction goes", async () =>
{
  const { operations, audience, stranger, spend, taxi } = await world();
  const spent = await spend("2026-12-20", 8735, taxi.id, "Mercado Central");
  const attached = await operations.attachReceipt(audience, {
    transactionId: spent.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array([1, 2, 3]),
    readAmountCents: 8735,
    readDate: "2026-12-20",
    readMerchant: "Mercado Central",
  });
  if (!attached.ok) throw new Error(attached.refused);
  expect(attached.value).toMatchObject({
    readAmountCents: 8735,
    readDate: "2026-12-20",
    readMerchant: "Mercado Central",
  });
  const kept = await operations.openReceipt(audience, attached.value.id);
  expect(kept.ok && [...kept.value.content]).toEqual([1, 2, 3]);
  expect((await operations.openReceipt(stranger, attached.value.id)).ok).toBe(false);
  expect(
    (await operations.attachReceipt(stranger, {
      transactionId: spent.id,
      fileName: "x",
      contentType: "image/jpeg",
      content: new Uint8Array([1]),
    })).ok,
  ).toBe(false);
  await operations.deleteTransaction(audience, spent.id);
  expect((await operations.openReceipt(audience, attached.value.id)).ok).toBe(false);
});

it("criterion 8, at the domain: exports every transaction of the period with its receipts, formulas kept as text", async () =>
{
  const { operations, audience, spend, taxi, travel, cashbook } = await world();
  const first = await spend("2026-11-10", 3250, taxi.id, "=cmd|' /C calc'!A0");
  await spend("2026-11-20", 1000, travel.id, "Almoço, com vírgula");
  await spend("2026-12-05", 9900, travel.id, "Fora do período");
  await operations.attachReceipt(audience, {
    transactionId: first.id,
    fileName: "taxi.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array([1]),
  });
  const exported = await operations.export(audience, cashbook.id, { from: "2026-11-01", to: "2026-11-30" });
  if (!exported.ok) throw new Error(exported.refused);
  expect(exported.value.transactions).toHaveLength(2);
  expect(exported.value.receipts.map(({ fileName }) => fileName)).toEqual(["taxi.jpg"]);
  const csv = transactionsCsv(
    "BRL",
    exported.value.transactions,
    exported.value.accounts,
    exported.value.receipts,
  );
  expect(csv.split("\n")).toHaveLength(3);
  expect(csv).toContain("Viagem › Táxi");
  expect(csv).toContain("taxi.jpg");
  expect(csv).toContain("\"Almoço, com vírgula\"");
  expect(csv).toContain("'=cmd");
  expect(csv).not.toContain("Fora do período");
});
