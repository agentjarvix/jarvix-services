import type { Cashbook, CashbookOwnerKind, NewCashbook } from "../../entities/finance/cashbook.ts";
import type { FinanceAccount, NewFinanceAccount } from "../../entities/finance/finance-account.ts";
import type {
  FinanceTransaction,
  NewFinanceTransaction,
  NewReceipt,
  Receipt,
  TransactionStatus,
} from "../../entities/finance/finance-transaction.ts";

/** The platform, the customer and the agent together; an agent's id is unique only within its customer, so nothing is ever read or written by the agent alone. */
export interface FinanceTenantScope
{
  readonly platformId: string;
  readonly tenantId: string;
}

export interface FinanceScope extends FinanceTenantScope
{
  readonly agentId: string;
}

/** A call that is for one agent, or, with no agent, for the customer as a whole. */
export interface FinanceCallScope extends FinanceTenantScope
{
  readonly agentId?: string;
}

/** The owners whose cashbooks a call may open. */
export interface CashbookOwners
{
  readonly personIds: readonly string[];
  readonly groupIds: readonly string[];
  readonly agent: boolean;
}

/** A period of local dates, both ends inclusive; an end that is absent is open. */
export interface Period
{
  readonly from?: string;
  readonly to?: string;
}

export interface TransactionFilter
{
  readonly from?: string;
  readonly to?: string;
  readonly statuses?: readonly TransactionStatus[];
  readonly accountId?: string;
  /** The bills due from and to these dates, both inclusive. */
  readonly billDueFrom?: string;
  readonly billDueTo?: string;
  readonly text?: string;
  readonly limit: number;
}

/** What went into and out of an account across recorded transactions. */
export interface AccountFlow
{
  readonly accountId: string;
  readonly inCents: number;
  readonly outCents: number;
}

export interface PlatformTransactionSaved
{
  readonly transaction: FinanceTransaction;
  /** False when the platform had sent it before: the earlier one is what is kept. */
  readonly created: boolean;
}

/** The decision of work done while the original transaction is locked: refused, or what to write. */
export interface LockedRefusal
{
  readonly kind: "REFUSED";
  readonly refused: string;
}

export interface RefundToInsert
{
  readonly kind: "INSERT";
  readonly transaction: NewFinanceTransaction;
}

export interface ChangeToWrite
{
  readonly kind: "UPDATE";
  readonly transaction: FinanceTransaction;
}

export type RefundDecision = LockedRefusal | RefundToInsert;
export type ChangeDecision = LockedRefusal | ChangeToWrite;

/** What a refund came to: refused, or kept (created false when it was kept before). */
export interface RefundKept extends PlatformTransactionSaved
{
  readonly kind: "SAVED";
}

export type RefundSaved = LockedRefusal | RefundKept;

/** What a change came to: refused, or the transaction as written. */
export interface ChangeKept
{
  readonly kind: "SAVED";
  readonly transaction: FinanceTransaction;
}

export type ChangeSaved = LockedRefusal | ChangeKept;

export interface IFinanceRepository
{
  listCashbooks(scope: FinanceScope, owners: CashbookOwners): Promise<readonly Cashbook[]>;
  getCashbook(scope: FinanceScope, cashbookId: string): Promise<Cashbook | null>;
  findCashbook(
    scope: FinanceScope,
    ownerKind: CashbookOwnerKind,
    ownerId: string | null,
    name: string,
  ): Promise<Cashbook | null>;
  createCashbook(scope: FinanceScope, cashbook: NewCashbook): Promise<Cashbook>;

  listAccounts(scope: FinanceScope, cashbookId: string): Promise<readonly FinanceAccount[]>;
  createAccount(scope: FinanceScope, account: NewFinanceAccount): Promise<FinanceAccount>;
  updateAccount(scope: FinanceScope, account: FinanceAccount): Promise<void>;

  /** All or none are kept. */
  insertTransactions(
    scope: FinanceScope,
    transactions: readonly NewFinanceTransaction[],
  ): Promise<readonly FinanceTransaction[]>;
  /** Keeps the platform's transaction once for its external id, however many times it is sent. */
  savePlatformTransaction(
    scope: FinanceScope,
    transaction: NewFinanceTransaction,
  ): Promise<PlatformTransactionSaved>;
  /**
   * Saves a refund in ONE transaction that locks the original first, so two refunds sent at once are decided one after the
   * other, each seeing the one before. A refund already kept under its own id is returned as it is, without asking.
   */
  saveRefund(
    scope: FinanceScope,
    originalExternalId: string,
    refundExternalId: string,
    decide: (original: FinanceTransaction | null, refunds: readonly FinanceTransaction[]) => RefundDecision,
  ): Promise<RefundSaved>;
  /** Changes what the platform sent in ONE transaction that locks it first, seeing the refunds made against it. */
  changeSent(
    scope: FinanceScope,
    externalId: string,
    decide: (found: FinanceTransaction | null, refunds: readonly FinanceTransaction[]) => ChangeDecision,
  ): Promise<ChangeSaved>;
  getTransaction(scope: FinanceScope, transactionId: string): Promise<FinanceTransaction | null>;
  findByExternalId(scope: FinanceScope, externalId: string): Promise<FinanceTransaction | null>;
  updateTransaction(scope: FinanceScope, transaction: FinanceTransaction): Promise<void>;
  /** One card bill confirmed, all or nothing: the purchases that enter, and the scheduled ones that become recorded, in the bill of the PDF. */
  applyCardBill(
    scope: FinanceScope,
    inserts: readonly NewFinanceTransaction[],
    recordIds: readonly string[],
    billDueDate: string,
  ): Promise<readonly FinanceTransaction[]>;
  deleteTransaction(scope: FinanceScope, transactionId: string): Promise<void>;
  findTransactions(
    scope: FinanceScope,
    cashbookId: string,
    filter: TransactionFilter,
  ): Promise<readonly FinanceTransaction[]>;

  /** Recorded transactions only, in the period when one is given. */
  flows(scope: FinanceScope, cashbookId: string, period: Period): Promise<readonly AccountFlow[]>;
  firstRecordedDate(scope: FinanceScope, cashbookId: string): Promise<string | null>;
  /** Marks the summary as offered; false when it was offered before. */
  markSummaryOffered(scope: FinanceScope, cashbookId: string, at: Date): Promise<boolean>;

  addReceipt(scope: FinanceScope, receipt: NewReceipt): Promise<Receipt>;
  listReceipts(scope: FinanceScope, transactionIds: readonly string[]): Promise<readonly Receipt[]>;
  getReceipt(scope: FinanceScope, receiptId: string): Promise<Receipt | null>;
  /** The keys of the receipt files in a person's own cashbooks. Read before the files are deleted and the rows erased. */
  receiptKeysOfPerson(scope: FinanceScope, personId: string): Promise<readonly string[]>;
  /** The keys of the receipt files in a group's cashbooks. */
  receiptKeysOfGroup(scope: FinanceScope, groupId: string): Promise<readonly string[]>;
  /** Erases a person: their own cashbooks leave with everything in them, and they are no one's author in the others. */
  erasePerson(scope: FinanceScope, personId: string): Promise<void>;
  /** Erases a group's cashbooks. */
  eraseGroup(scope: FinanceScope, groupId: string): Promise<void>;
  /** The keys of the receipt files of the agent of the scope, in every cashbook it has. */
  receiptKeysOfAgent(scope: FinanceScope): Promise<readonly string[]>;
  /** Erases the agent: its cashbooks leave with the accounts, transactions and receipts in them. */
  eraseAgent(scope: FinanceScope): Promise<void>;
  /** The keys of the receipt files of every agent of the customer of the scope. */
  receiptKeysOfTenant(scope: FinanceTenantScope): Promise<readonly string[]>;
  /** Erases the customer: the cashbooks of every one of its agents leave, with everything in them. */
  eraseTenant(scope: FinanceTenantScope): Promise<void>;
}
