/** A draft and a scheduled one count in no balance; a recorded one does; a cancelled one counts as if it never came in. */
export type TransactionStatus = "DRAFT" | "SCHEDULED" | "RECORDED" | "CANCELLED";

/** Who made it: a person in conversation, or the application itself, which alone may change its amount and date. */
export type TransactionOrigin = "PERSON" | "APPLICATION";

export interface FinanceTransaction
{
  readonly id: string;
  readonly cashbookId: string;
  /** The local date, such as 2026-12-24. */
  readonly date: string;
  readonly amountCents: number;
  readonly fromAccountId: string | null;
  readonly toAccountId: string | null;
  readonly description: string;
  readonly tags: readonly string[];
  readonly status: TransactionStatus;
  readonly origin: TransactionOrigin;
  /** The application's own id of a transaction it sent. */
  readonly externalId: string | null;
  /** The transaction a refund gives back. */
  readonly refundOfId: string | null;
  /** The due date of the card bill it is part of. */
  readonly billDueDate: string | null;
  readonly reminderId: string | null;
  readonly createdById: string | null;
}

export type NewFinanceTransaction = Omit<FinanceTransaction, "id">;

/** The copy of a receipt the service keeps, and what was read from it. */
export interface Receipt
{
  readonly id: string;
  readonly transactionId: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly content: Uint8Array;
  readonly readAmountCents: number | null;
  readonly readDate: string | null;
  readonly readMerchant: string | null;
}

export type NewReceipt = Omit<Receipt, "id">;

/** A receipt without its bytes, for lists. */
export type ReceiptSummary = Omit<Receipt, "content">;
