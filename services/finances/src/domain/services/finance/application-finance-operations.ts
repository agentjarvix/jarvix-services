import type { Cashbook } from "../../entities/finance/cashbook.ts";
import type { FinanceAccount } from "../../entities/finance/finance-account.ts";
import type { FinanceTransaction } from "../../entities/finance/finance-transaction.ts";
import type { FinanceScope, IFinanceRepository } from "../../repositories/finance/i-finance-repository.ts";
import { saveAccountIn, type SaveAccountInput } from "./finance-operations.ts";
import { accountNotFound, accountsOf } from "./finance-support.ts";
import { done, type Outcome, refuse } from "./outcome.ts";

export interface SendTransactionInput
{
  /** The application's own id of this transaction: sent again, it is still one. */
  readonly externalId: string;
  readonly cashbookId: string;
  readonly date: string;
  readonly amountCents: number;
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly description: string;
  readonly tags: readonly string[];
}

export interface RefundInput
{
  /** The application's id of the transaction that is given back. */
  readonly originalExternalId: string;
  /** The application's id of the refund itself. */
  readonly externalId: string;
  readonly date: string;
  readonly amountCents: number;
  readonly description: string;
}

export interface SentTransaction
{
  readonly transaction: FinanceTransaction;
  /** False when the application had sent it before. */
  readonly created: boolean;
}

export interface SentChange
{
  readonly date?: string;
  readonly amountCents?: number;
}

/**
 * What the application does in the tenant's own cashbook, on nobody's behalf. It never reaches the cashbook of a person
 * or of a group.
 */
export class ApplicationFinanceOperations
{
  constructor(private readonly repository: IFinanceRepository)
  {}

  async saveCashbook(scope: FinanceScope, name: string, currency: string): Promise<Cashbook>
  {
    const existing = await this.repository.findCashbook(scope, "TENANT", null, name);
    return existing
      ?? await this.repository.createCashbook(scope, { ownerKind: "TENANT", ownerId: null, name, currency });
  }

  async saveAccount(scope: FinanceScope, input: SaveAccountInput): Promise<Outcome<FinanceAccount>>
  {
    const cashbook = await this.tenantCashbook(scope, input.cashbookId);
    if (!cashbook.ok) return cashbook;
    return saveAccountIn(this.repository, scope, input);
  }

  async send(scope: FinanceScope, input: SendTransactionInput): Promise<Outcome<SentTransaction>>
  {
    const cashbook = await this.tenantCashbook(scope, input.cashbookId);
    if (!cashbook.ok) return cashbook;
    const accounts = await accountsOf(this.repository, scope, input.cashbookId);
    if (!accounts.has(input.fromAccountId) || !accounts.has(input.toAccountId))
    {
      return refuse(accountNotFound);
    }
    if (input.fromAccountId === input.toAccountId)
    {
      return refuse("The money must go from one account to another.");
    }
    const saved = await this.repository.saveApplicationTransaction(scope, {
      cashbookId: input.cashbookId,
      date: input.date,
      amountCents: input.amountCents,
      fromAccountId: input.fromAccountId,
      toAccountId: input.toAccountId,
      description: input.description,
      tags: input.tags,
      status: "RECORDED",
      origin: "APPLICATION",
      externalId: input.externalId,
      refundOfId: null,
      billDueDate: null,
      reminderId: null,
      createdById: null,
    });
    return done(saved);
  }

  /** A payment recorded by mistake: it counts in no balance, as if it had never come in. */
  async cancel(scope: FinanceScope, externalId: string): Promise<Outcome<FinanceTransaction>>
  {
    const found = await this.repository.findByExternalId(scope, externalId);
    if (found === null) return refuse("There is no transaction with that id.");
    if (found.refundOfId !== null) return refuse("A refund is not cancelled here.");
    if (found.status === "CANCELLED") return done(found);
    const cancelled: FinanceTransaction = { ...found, status: "CANCELLED" };
    await this.repository.updateTransaction(scope, cancelled);
    return done(cancelled);
  }

  /**
   * A refund or a dispute is a new transaction on the day the money went back, linked to the original, which stays as it
   * was. It goes the other way, for the amount returned, which may not exceed what was not returned yet.
   */
  async refund(scope: FinanceScope, input: RefundInput): Promise<Outcome<SentTransaction>>
  {
    const again = await this.repository.findByExternalId(scope, input.externalId);
    if (again !== null) return done({ transaction: again, created: false });
    const original = await this.repository.findByExternalId(scope, input.originalExternalId);
    if (original === null || original.status !== "RECORDED" || original.refundOfId !== null)
    {
      return refuse("There is no recorded transaction with that id to give back.");
    }
    if (original.fromAccountId === null || original.toAccountId === null)
    {
      return refuse("This one has no accounts.");
    }
    const returned = (await this.repository.findRefunds(scope, original.id))
      .filter(({ status }) => status === "RECORDED")
      .reduce((total, { amountCents }) => total + amountCents, 0);
    if (input.amountCents > original.amountCents - returned)
    {
      return refuse("The refund is more than what was not given back yet.");
    }
    return done(
      await this.repository.saveApplicationTransaction(scope, {
        cashbookId: original.cashbookId,
        date: input.date,
        amountCents: input.amountCents,
        fromAccountId: original.toAccountId,
        toAccountId: original.fromAccountId,
        description: input.description,
        tags: original.tags,
        status: "RECORDED",
        origin: "APPLICATION",
        externalId: input.externalId,
        refundOfId: original.id,
        billDueDate: null,
        reminderId: null,
        createdById: null,
      }),
    );
  }

  /** The amount and the date of what the application sent change only through the application. */
  async change(
    scope: FinanceScope,
    externalId: string,
    change: SentChange,
  ): Promise<Outcome<FinanceTransaction>>
  {
    const found = await this.repository.findByExternalId(scope, externalId);
    if (found === null) return refuse("There is no transaction with that id.");
    if (found.refundOfId !== null || found.status === "CANCELLED") return refuse("This one is not changed.");
    const changed: FinanceTransaction = {
      ...found,
      ...(change.date === undefined ? {} : { date: change.date }),
      ...(change.amountCents === undefined ? {} : { amountCents: change.amountCents }),
    };
    await this.repository.updateTransaction(scope, changed);
    return done(changed);
  }

  private async tenantCashbook(scope: FinanceScope, cashbookId: string): Promise<Outcome<Cashbook>>
  {
    const cashbook = await this.repository.getCashbook(scope, cashbookId);
    return cashbook?.ownerKind === "TENANT"
      ? done(cashbook)
      : refuse("There is no such cashbook of the tenant.");
  }
}
