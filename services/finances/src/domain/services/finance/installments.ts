import type { NewFinanceTransaction } from "../../entities/finance/finance-transaction.ts";
import { consecutiveBillDueDates } from "./card-bill.ts";
import { addMonths } from "./local-date.ts";

export interface InstallmentPlan
{
  readonly cashbookId: string;
  readonly cardAccountId: string;
  readonly categoryAccountId: string;
  readonly purchaseDate: string;
  readonly firstBillDueDate: string;
  readonly installmentCents: number;
  readonly count: number;
  readonly description: string;
  readonly tags: readonly string[];
  readonly createdById: string | null;
}

/**
 * "10x de 300" is ten scheduled expenses on the card, one in each of ten consecutive bills. Each one is dated a month
 * after the one before, from the purchase, and counts in no balance until its bill is confirmed.
 */
export function scheduledInstallments(plan: InstallmentPlan): readonly NewFinanceTransaction[]
{
  const dueDates = consecutiveBillDueDates(plan.firstBillDueDate, plan.count);
  return dueDates.map((billDueDate, index): NewFinanceTransaction => ({
    cashbookId: plan.cashbookId,
    date: addMonths(plan.purchaseDate, index),
    amountCents: plan.installmentCents,
    fromAccountId: plan.cardAccountId,
    toAccountId: plan.categoryAccountId,
    description: `${plan.description} (${String(index + 1)}/${String(plan.count)})`,
    tags: plan.tags,
    status: "SCHEDULED",
    origin: "PERSON",
    externalId: null,
    refundOfId: null,
    billDueDate,
    reminderId: null,
    createdById: plan.createdById,
  }));
}
