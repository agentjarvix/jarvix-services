import type { FinanceTransaction } from "../../entities/finance/finance-transaction.ts";

/** What of a payment was already given back: its recorded refunds. */
export function refundedCents(refunds: readonly FinanceTransaction[]): number
{
  return refunds.filter(({ status }) => status === "RECORDED").reduce(
    (total, { amountCents }) => total + amountCents,
    0,
  );
}

/** What may still be given back of a payment. */
export function refundableCents(original: FinanceTransaction, refunds: readonly FinanceTransaction[]): number
{
  return original.amountCents - refundedCents(refunds);
}
