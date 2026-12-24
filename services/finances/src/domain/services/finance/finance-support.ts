import type { Cashbook } from "../../entities/finance/cashbook.ts";
import type { AccountBalance, FinanceAccount } from "../../entities/finance/finance-account.ts";
import type { FinanceTransaction } from "../../entities/finance/finance-transaction.ts";
import type {
  AccountFlow,
  FinanceScope,
  IFinanceRepository,
} from "../../repositories/finance/i-finance-repository.ts";
import { type CashbookAudience, opens } from "./cashbook-audience.ts";
import { done, type Outcome, refuse } from "./outcome.ts";

export const cashbookNotFound = "There is no such cashbook for this person here.";
export const accountNotFound = "There is no such account in that cashbook.";

/** The cashbook a call opens, or the refusal. A cashbook the call does not open is told as not found, never as forbidden. */
export async function openCashbook(
  repository: IFinanceRepository,
  audience: CashbookAudience,
  cashbookId: string,
): Promise<Outcome<Cashbook>>
{
  const cashbook = await repository.getCashbook(audience.scope, cashbookId);
  if (cashbook === null || !opens(audience.owners, cashbook)) return refuse(cashbookNotFound);
  return done(cashbook);
}

/** The accounts of a cashbook by id. */
export async function accountsOf(
  repository: IFinanceRepository,
  scope: FinanceScope,
  cashbookId: string,
): Promise<ReadonlyMap<string, FinanceAccount>>
{
  return new Map((await repository.listAccounts(scope, cashbookId)).map((account) => [account.id, account]));
}

/** What an account holds as people say it: money kept, money owed, what came in as income, what went out as expense. */
export function naturalAmountCents(account: FinanceAccount, flow: AccountFlow | undefined): number
{
  const inCents = flow?.inCents ?? 0;
  const outCents = flow?.outCents ?? 0;
  return account.kind === "MONEY" || account.kind === "EXPENSE" ? inCents - outCents : outCents - inCents;
}

export function balancesOf(
  accounts: Iterable<FinanceAccount>,
  flows: readonly AccountFlow[],
): readonly AccountBalance[]
{
  const flowOf = new Map(flows.map((flow) => [flow.accountId, flow]));
  return [...accounts].map((account) => ({
    account,
    amountCents: naturalAmountCents(account, flowOf.get(account.id)),
  }));
}

/** A transaction counts in a balance only once recorded. */
export function counts(transaction: FinanceTransaction): boolean
{
  return transaction.status === "RECORDED";
}
