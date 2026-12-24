import { z } from "zod";
import {
  AccountViewSchema,
  CashbookViewSchema,
  TransactionViewSchema,
} from "../../src/infrastructure/mcp/finance-views.ts";
import { call, type Caller, type McpHarness } from "./mcp-harness.ts";

const Refused = z.looseObject({ refused: z.string() });
const CashbookAnswer = z.looseObject({ cashbook: CashbookViewSchema });
const AccountAnswer = z.looseObject({ account: AccountViewSchema });
const TransactionAnswer = z.looseObject({
  transaction: TransactionViewSchema,
  needsReminder: z.boolean().optional(),
  created: z.boolean().optional(),
});
const TransactionsAnswer = z.looseObject({ transactions: z.array(TransactionViewSchema) });
const CashbooksAnswer = z.looseObject({
  cashbooks: z.array(z.looseObject({ cashbook: CashbookViewSchema, accounts: z.array(AccountViewSchema) })),
});
const BalancesAnswer = z.looseObject({
  currency: z.string(),
  accounts: z.array(z.looseObject({ account: AccountViewSchema, amount: z.number() })),
});

export type CashbookView = z.infer<typeof CashbookViewSchema>;
export type AccountView = z.infer<typeof AccountViewSchema>;
export type TransactionView = z.infer<typeof TransactionViewSchema>;

/** The reason a call was refused, or undefined when it was not. */
export function refusal(answer: unknown): string | undefined
{
  const read = Refused.safeParse(answer);
  return read.success ? read.data.refused : undefined;
}

export async function cashbooksOf(harness: McpHarness, caller: Caller): Promise<readonly CashbookView[]>
{
  const answer = await call(harness, caller, "list_cashbooks", {});
  return CashbooksAnswer.parse(answer).cashbooks.map(({ cashbook }) => cashbook);
}

export async function openedCashbook(
  harness: McpHarness,
  caller: Caller,
  input: Record<string, unknown>,
): Promise<CashbookView>
{
  return CashbookAnswer.parse(await call(harness, caller, "save_cashbook", input)).cashbook;
}

export async function account(
  harness: McpHarness,
  caller: Caller,
  cashbookId: string,
  name: string,
  kind: AccountView["kind"],
  extra: Record<string, unknown> = {},
): Promise<AccountView>
{
  return AccountAnswer.parse(
    await call(harness, caller, "save_finance_account", { cashbookId, name, kind, ...extra }),
  )
    .account;
}

export async function transaction(
  harness: McpHarness,
  caller: Caller,
  input: Record<string, unknown>,
): Promise<TransactionView>
{
  return TransactionAnswer.parse(await call(harness, caller, "save_transaction", input)).transaction;
}

/** The balance of each account by name, for all time or a period. */
export async function balances(
  harness: McpHarness,
  caller: Caller,
  cashbookId: string,
  period: Record<string, unknown> = {},
): Promise<ReadonlyMap<string, number>>
{
  const answer = BalancesAnswer.parse(await call(harness, caller, "get_balances", { cashbookId, ...period }));
  return new Map(answer.accounts.map((entry) => [entry.account.name, entry.amount]));
}

export async function transactionsOf(
  harness: McpHarness,
  caller: Caller,
  cashbookId: string,
  input: Record<string, unknown> = {},
): Promise<readonly TransactionView[]>
{
  return TransactionsAnswer.parse(await call(harness, caller, "find_transactions", { cashbookId, ...input }))
    .transactions;
}

export interface SentTransaction
{
  readonly transaction: TransactionView;
  readonly created: boolean;
}

export function sentTransaction(answer: unknown): SentTransaction
{
  const read = TransactionAnswer.parse(answer);
  return { transaction: read.transaction, created: read.created ?? false };
}
