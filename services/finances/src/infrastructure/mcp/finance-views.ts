import { z } from "zod";
import type { Cashbook } from "../../domain/entities/finance/cashbook.ts";
import type { FinanceAccount } from "../../domain/entities/finance/finance-account.ts";
import type { FinanceTransaction, Receipt } from "../../domain/entities/finance/finance-transaction.ts";
import { fromCents, hasCentsPrecision, toCents } from "../../domain/services/finance/money.ts";
import type { Outcome } from "../../domain/services/finance/outcome.ts";

export const CashbookViewSchema = z.strictObject({
  id: z.uuid(),
  ownerKind: z.enum(["PERSON", "GROUP", "TENANT"]),
  ownerId: z.string().nullable(),
  name: z.string(),
  currency: z.string(),
});

export const AccountViewSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  kind: z.enum(["MONEY", "DEBT", "INCOME", "EXPENSE"]),
  parentAccountId: z.uuid().nullable(),
  cardClosingDay: z.int().nullable(),
  cardDueDay: z.int().nullable(),
});

export const TransactionViewSchema = z.strictObject({
  id: z.uuid(),
  cashbookId: z.uuid(),
  date: z.string(),
  amount: z.number(),
  fromAccountId: z.uuid().nullable(),
  toAccountId: z.uuid().nullable(),
  description: z.string(),
  tags: z.array(z.string()),
  status: z.enum(["DRAFT", "SCHEDULED", "RECORDED", "CANCELLED"]),
  origin: z.enum(["PERSON", "APPLICATION"]),
  externalId: z.string().nullable(),
  refundOfId: z.uuid().nullable(),
  billDueDate: z.string().nullable(),
  reminderId: z.string().nullable(),
});

export const ReceiptViewSchema = z.strictObject({
  id: z.uuid(),
  transactionId: z.uuid(),
  fileName: z.string(),
  contentType: z.string(),
  size: z.number().int(),
  readAmount: z.number().nullable(),
  readDate: z.string().nullable(),
  readMerchant: z.string().nullable(),
});

export type CashbookView = z.infer<typeof CashbookViewSchema>;
export type AccountView = z.infer<typeof AccountViewSchema>;
export type TransactionView = z.infer<typeof TransactionViewSchema>;
export type ReceiptView = z.infer<typeof ReceiptViewSchema>;

export function cashbookView(cashbook: Cashbook): CashbookView
{
  return {
    id: cashbook.id,
    ownerKind: cashbook.ownerKind,
    ownerId: cashbook.ownerId,
    name: cashbook.name,
    currency: cashbook.currency,
  };
}

export function accountView(account: FinanceAccount): AccountView
{
  return {
    id: account.id,
    name: account.name,
    kind: account.kind,
    parentAccountId: account.parentAccountId,
    cardClosingDay: account.cardClosingDay,
    cardDueDay: account.cardDueDay,
  };
}

export function transactionView(transaction: FinanceTransaction): TransactionView
{
  return {
    id: transaction.id,
    cashbookId: transaction.cashbookId,
    date: transaction.date,
    amount: fromCents(transaction.amountCents),
    fromAccountId: transaction.fromAccountId,
    toAccountId: transaction.toAccountId,
    description: transaction.description,
    tags: [...transaction.tags],
    status: transaction.status,
    origin: transaction.origin,
    externalId: transaction.externalId,
    refundOfId: transaction.refundOfId,
    billDueDate: transaction.billDueDate,
    reminderId: transaction.reminderId,
  };
}

export function receiptView(receipt: Receipt): ReceiptView
{
  return {
    id: receipt.id,
    transactionId: receipt.transactionId,
    fileName: receipt.fileName,
    contentType: receipt.contentType,
    size: receipt.sizeBytes,
    readAmount: receipt.readAmountCents === null ? null : fromCents(receipt.readAmountCents),
    readDate: receipt.readDate,
    readMerchant: receipt.readMerchant,
  };
}

/** An amount in the currency's units with at most two decimals, as people tell it: 49.90. */
export const AmountSchema = z.number().positive().max(1_000_000_000_000).refine(hasCentsPrecision, {
  error: "At most two decimals",
});

/** An amount a bill shows, which is negative when it gives money back; never zero. */
export const SignedAmountSchema = z.number().min(-1_000_000_000_000).max(1_000_000_000_000).refine(
  (amount) => amount !== 0 && hasCentsPrecision(amount),
  { error: "Not zero, with at most two decimals" },
);

export function cents(amount: number): number
{
  return toCents(amount);
}

export type Refused = { readonly refused: string; };

/** An operation's outcome as a tool answers it. */
export function answered<Value, Result extends Record<string, unknown>>(
  outcome: Outcome<Value>,
  map: (value: Value) => Result,
): Result | Refused
{
  return outcome.ok ? map(outcome.value) : { refused: outcome.refused };
}
