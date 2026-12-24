import type { Cashbook } from "../../entities/finance/cashbook.ts";
import type { FinanceAccount } from "../../entities/finance/finance-account.ts";
import type { FinanceTransaction } from "../../entities/finance/finance-transaction.ts";
import type {
  ChangeDecision,
  FinanceScope,
  IFinanceRepository,
  RefundDecision,
} from "../../repositories/finance/i-finance-repository.ts";
import { saveAccountIn, type SaveAccountInput } from "./finance-operations.ts";
import { accountNotFound, accountsOf } from "./finance-support.ts";
import { done, type Outcome, refuse } from "./outcome.ts";
import { refundableCents, refundedCents } from "./refunds.ts";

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
    const saved = await this.repository.saveRefund(
      scope,
      input.originalExternalId,
      input.externalId,
      (original, refunds): RefundDecision =>
      {
        if (original === null || original.status !== "RECORDED" || original.refundOfId !== null)
        {
          return { kind: "REFUSED", refused: "There is no recorded transaction with that id to give back." };
        }
        if (original.fromAccountId === null || original.toAccountId === null)
        {
          return { kind: "REFUSED", refused: "This one has no accounts." };
        }
        if (input.amountCents > refundableCents(original, refunds))
        {
          return { kind: "REFUSED", refused: "The refund is more than what was not given back yet." };
        }
        return {
          kind: "INSERT",
          transaction: {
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
          },
        };
      },
    );
    return saved.kind === "REFUSED"
      ? refuse(saved.refused)
      : done({ transaction: saved.transaction, created: saved.created });
  }

  /**
   * The amount and the date of what the application sent change only through the application. An amount cannot go below
   * what was already given back of it.
   */
  async change(
    scope: FinanceScope,
    externalId: string,
    change: SentChange,
  ): Promise<Outcome<FinanceTransaction>>
  {
    const saved = await this.repository.changeSent(scope, externalId, (found, refunds): ChangeDecision =>
    {
      if (found === null) return { kind: "REFUSED", refused: "There is no transaction with that id." };
      if (found.refundOfId !== null || found.status === "CANCELLED")
      {
        return { kind: "REFUSED", refused: "This one is not changed." };
      }
      if (change.amountCents !== undefined && change.amountCents < refundedCents(refunds))
      {
        return { kind: "REFUSED", refused: "The amount cannot be lower than what was already given back." };
      }
      return {
        kind: "UPDATE",
        transaction: {
          ...found,
          ...(change.date === undefined ? {} : { date: change.date }),
          ...(change.amountCents === undefined ? {} : { amountCents: change.amountCents }),
        },
      };
    });
    return saved.kind === "REFUSED" ? refuse(saved.refused) : done(saved.transaction);
  }

  private async tenantCashbook(scope: FinanceScope, cashbookId: string): Promise<Outcome<Cashbook>>
  {
    const cashbook = await this.repository.getCashbook(scope, cashbookId);
    return cashbook?.ownerKind === "TENANT"
      ? done(cashbook)
      : refuse("There is no such cashbook of the tenant.");
  }
}
