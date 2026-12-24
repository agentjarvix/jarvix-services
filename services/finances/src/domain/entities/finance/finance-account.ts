/** Money kept (MONEY), money owed (DEBT), where money comes from (INCOME) or goes to (EXPENSE). */
export type FinanceAccountKind = "MONEY" | "DEBT" | "INCOME" | "EXPENSE";

export interface FinanceAccount
{
  readonly id: string;
  readonly cashbookId: string;
  readonly name: string;
  readonly kind: FinanceAccountKind;
  /** A subcategory has its category as parent; only income and expense categories have one. */
  readonly parentAccountId: string | null;
  /** The days of a card's bill, for a debt account that is a card. */
  readonly cardClosingDay: number | null;
  readonly cardDueDay: number | null;
  readonly archived: boolean;
}

export type NewFinanceAccount = Omit<FinanceAccount, "id" | "archived">;

/** The balance of an account as people say it: what is kept, what is owed, what came in or what went out. */
export interface AccountBalance
{
  readonly account: FinanceAccount;
  readonly amountCents: number;
}
