import { expect, it } from "vitest";
import type { FinanceTransaction } from "../src/domain/entities/finance/finance-transaction.ts";
import { matchBillPurchases } from "../src/domain/services/finance/card-bill-matching.ts";
import { billDueDateFor, consecutiveBillDueDates } from "../src/domain/services/finance/card-bill.ts";
import { addMonths, lastDayOfMonth } from "../src/domain/services/finance/local-date.ts";
import { hasCentsPrecision, toCents } from "../src/domain/services/finance/money.ts";
import { refundableCents, refundedCents } from "../src/domain/services/finance/refunds.ts";

it("puts a purchase in the bill that closes after it, due on the bill's day", () =>
{
  // Closing on the 10th, due on the 20th: the due day comes after closing, so the same month.
  expect(billDueDateFor("2026-11-10", 10, 20)).toBe("2026-11-20");
  expect(billDueDateFor("2026-11-11", 10, 20)).toBe("2026-12-20");
  // Closing on the 25th, due on the 5th: due the month after the closing one.
  expect(billDueDateFor("2026-12-26", 25, 5)).toBe("2027-02-05");
  expect(billDueDateFor("2026-12-25", 25, 5)).toBe("2027-01-05");
  expect(consecutiveBillDueDates("2026-11-30", 3)).toEqual(["2026-11-30", "2026-12-30", "2027-01-30"]);
});

it("counts months without leaving a short month", () =>
{
  expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
  expect(addMonths("2026-12-15", 2)).toBe("2027-02-15");
  expect(addMonths("2026-03-31", -1)).toBe("2026-02-28");
  expect(lastDayOfMonth("2028-02")).toBe("2028-02-29");
});

it("keeps amounts as whole cents", () =>
{
  expect(toCents(45.9)).toBe(4590);
  expect(toCents(0.1 + 0.2)).toBe(30);
  expect(hasCentsPrecision(10.005)).toBe(false);
  expect(hasCentsPrecision(10.5)).toBe(true);
});

function recorded(
  id: string,
  date: string,
  amountCents: number,
  description: string,
  status: FinanceTransaction["status"] = "RECORDED",
): FinanceTransaction
{
  return {
    id,
    cashbookId: "c",
    date,
    amountCents,
    fromAccountId: "card",
    toAccountId: "x",
    description,
    tags: [],
    status,
    origin: "PERSON",
    externalId: null,
    refundOfId: null,
    billDueDate: null,
    reminderId: null,
    createdById: null,
  };
}

it("tells a purchase already told from a new one and from one that may be the same", () =>
{
  const told = [
    recorded("t1", "2026-11-12", 8000, "Mercado Central"),
    recorded("t2", "2026-11-20", 4590, "Feira"),
  ];
  const matches = matchBillPurchases(
    [
      { date: "2026-11-12", amountCents: 8000, description: "MERCADO CENTRAL SP" },
      { date: "2026-11-20", amountCents: 4590, description: "Farmácia" },
      { date: "2026-11-21", amountCents: 999, description: "Café" },
    ],
    [],
    told,
    "card",
  );
  expect(matches).toEqual([
    { kind: "TOLD", transactionId: "t1" },
    { kind: "UNCLEAR", candidateIds: ["t2"] },
    { kind: "NEW" },
  ]);
});

it("matches an installment once, even for two equal purchases", () =>
{
  const scheduled = [recorded("s1", "2026-11-15", 30000, "Geladeira (1/3)", "SCHEDULED")];
  const matches = matchBillPurchases(
    [
      { date: "2026-11-15", amountCents: 30000, description: "Geladeira" },
      { date: "2026-11-15", amountCents: 30000, description: "Geladeira" },
    ],
    scheduled,
    [],
    "card",
  );
  expect(matches.map(({ kind }) => kind)).toEqual(["INSTALLMENT", "NEW"]);
});

it("lets a payment be given back only up to what was not given back yet", () =>
{
  const payment = recorded("p", "2026-11-20", 10000, "Mensalidade");
  const refund = (id: string, amountCents: number, status: FinanceTransaction["status"] = "RECORDED") =>
    recorded(id, "2026-12-10", amountCents, "Reembolso", status);
  expect(refundableCents(payment, [])).toBe(10000);
  expect(refundableCents(payment, [refund("a", 3000), refund("b", 4000)])).toBe(3000);
  // A cancelled refund gave nothing back.
  expect(refundableCents(payment, [refund("a", 3000), refund("b", 4000, "CANCELLED")])).toBe(7000);
  expect(refundedCents([refund("a", 3000), refund("b", 4000)])).toBe(7000);
});
