import { randomUUID } from "node:crypto";
import type { Cashbook, CashbookOwnerKind } from "../../entities/finance/cashbook.ts";
import type {
  AccountBalance,
  FinanceAccount,
  FinanceAccountKind,
} from "../../entities/finance/finance-account.ts";
import type {
  FinanceTransaction,
  NewFinanceTransaction,
  Receipt,
  TransactionStatus,
} from "../../entities/finance/finance-transaction.ts";
import type { IFinanceRepository, Period } from "../../repositories/finance/i-finance-repository.ts";
import type { IReceiptStorage } from "../../repositories/finance/i-receipt-storage.ts";
import type { ISpreadsheetWriter } from "../../repositories/finance/i-spreadsheet-writer.ts";
import { billDueDateFor } from "./card-bill.ts";
import type { CashbookAudience } from "./cashbook-audience.ts";
import {
  type ExportedFile,
  receiptArchivePath,
  spreadsheetFileName,
  transactionsSheet,
  xlsxContentType,
} from "./export-sheet.ts";
import { accountNotFound, accountsOf, balancesOf, openCashbook } from "./finance-support.ts";
import { scheduledInstallments } from "./installments.ts";
import { firstDayOfMonth, lastDayOfMonth, monthOf } from "./local-date.ts";
import { done, type Outcome, refuse } from "./outcome.ts";

export interface CashbookWithAccounts
{
  readonly cashbook: Cashbook;
  readonly accounts: readonly FinanceAccount[];
}

export interface SaveCashbookInput
{
  readonly ownerKind: CashbookOwnerKind;
  /** The group's id for a group's cashbook; the person's and the tenant's are the call's own. */
  readonly groupId?: string;
  readonly name: string;
  readonly currency: string;
}

export interface SaveAccountInput
{
  readonly cashbookId: string;
  readonly name: string;
  readonly kind: FinanceAccountKind;
  /** The category a subcategory belongs to. */
  readonly parentAccountId?: string;
  readonly cardClosingDay?: number;
  readonly cardDueDay?: number;
}

export interface SaveTransactionInput
{
  readonly transactionId?: string;
  readonly cashbookId: string;
  readonly date: string;
  readonly amountCents: number;
  readonly fromAccountId?: string;
  readonly toAccountId?: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly status: TransactionStatus;
  readonly reminderId?: string;
}

export interface SavedTransaction
{
  readonly transaction: FinanceTransaction;
  /** A scheduled bill with a due date needs a Reminder before it is due, and has none yet. */
  readonly needsReminder: boolean;
}

export interface InstallmentsInput
{
  readonly cashbookId: string;
  readonly cardAccountId: string;
  readonly categoryAccountId: string;
  readonly purchaseDate: string;
  readonly installmentCents: number;
  readonly count: number;
  readonly description: string;
  readonly tags: readonly string[];
}

export interface TransactionQuery
{
  readonly cashbookId: string;
  readonly period: Period;
  readonly statuses?: readonly TransactionStatus[];
  readonly accountId?: string;
  readonly text?: string;
  readonly limit: number;
}

export interface ReceiptInput
{
  readonly transactionId: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly content: Uint8Array;
  readonly readAmountCents?: number;
  readonly readDate?: string;
  readonly readMerchant?: string;
}

export interface BalancesAnswer
{
  readonly cashbook: Cashbook;
  readonly balances: readonly AccountBalance[];
}

const maximumInstallments = 120;

/** What a person is told when the files of an export pass the limit. */
export const periodTooLargeRefusal =
  "The receipts of this period are too large to send together. Ask for a shorter period.";

/** What a person does in a cashbook their call opens, by what they say. Nothing here knows who the person is beyond that. */
export class FinanceOperations
{
  constructor(
    private readonly repository: IFinanceRepository,
    private readonly now: () => Date,
    private readonly storage: IReceiptStorage,
    private readonly spreadsheets: ISpreadsheetWriter,
  )
  {}

  async listCashbooks(audience: CashbookAudience): Promise<readonly CashbookWithAccounts[]>
  {
    const cashbooks = await this.repository.listCashbooks(audience.scope, audience.owners);
    return Promise.all(cashbooks.map(async (cashbook) => ({
      cashbook,
      accounts: await this.repository.listAccounts(audience.scope, cashbook.id),
    })));
  }

  async saveCashbook(audience: CashbookAudience, input: SaveCashbookInput): Promise<Outcome<Cashbook>>
  {
    let ownerId: string | null;
    if (input.ownerKind === "TENANT")
    {
      if (!audience.owners.tenant) return refuse("This person may not open the tenant's cashbook.");
      ownerId = null;
    }
    else if (input.ownerKind === "GROUP")
    {
      if (input.groupId === undefined || !audience.owners.groupIds.includes(input.groupId))
      {
        return refuse("That group's cashbooks do not open here.");
      }
      ownerId = input.groupId;
    }
    else
    {
      const [personId] = audience.owners.personIds;
      if (personId === undefined)
      {
        return refuse("A person's own cashbook does not open in a group's conversation.");
      }
      ownerId = personId;
    }
    const existing = await this.repository.findCashbook(audience.scope, input.ownerKind, ownerId, input.name);
    if (existing !== null) return done(existing);
    return done(
      await this.repository.createCashbook(audience.scope, {
        ownerKind: input.ownerKind,
        ownerId,
        name: input.name,
        currency: input.currency,
      }),
    );
  }

  async saveAccount(audience: CashbookAudience, input: SaveAccountInput): Promise<Outcome<FinanceAccount>>
  {
    const cashbook = await openCashbook(this.repository, audience, input.cashbookId);
    if (!cashbook.ok) return cashbook;
    return saveAccountIn(this.repository, audience.scope, input);
  }

  async saveTransaction(
    audience: CashbookAudience,
    input: SaveTransactionInput,
  ): Promise<Outcome<SavedTransaction>>
  {
    const cashbook = await openCashbook(this.repository, audience, input.cashbookId);
    if (!cashbook.ok) return cashbook;
    const accounts = await accountsOf(this.repository, audience.scope, input.cashbookId);
    const from = input.fromAccountId === undefined ? undefined : accounts.get(input.fromAccountId);
    const to = input.toAccountId === undefined ? undefined : accounts.get(input.toAccountId);
    if (
      (input.fromAccountId !== undefined && from === undefined)
      || (input.toAccountId !== undefined && to === undefined)
    )
    {
      return refuse(accountNotFound);
    }
    if (input.status !== "DRAFT" && (from === undefined || to === undefined))
    {
      return refuse(
        "A transaction that is not a draft says both where the money goes from and where it goes to.",
      );
    }
    if (input.status !== "DRAFT" && input.fromAccountId === input.toAccountId)
    {
      return refuse("The money must go from one account to another.");
    }
    const billDueDate = from !== undefined && from.cardClosingDay !== null && from.cardDueDay !== null
      ? billDueDateFor(input.date, from.cardClosingDay, from.cardDueDay)
      : null;
    const content: NewFinanceTransaction = {
      cashbookId: input.cashbookId,
      date: input.date,
      amountCents: input.amountCents,
      fromAccountId: input.fromAccountId ?? null,
      toAccountId: input.toAccountId ?? null,
      description: input.description,
      tags: input.tags,
      status: input.status,
      origin: "PERSON",
      externalId: null,
      refundOfId: null,
      billDueDate,
      reminderId: input.reminderId ?? null,
      createdById: audience.actorId,
    };
    if (input.transactionId === undefined)
    {
      const [saved] = await this.repository.insertTransactions(audience.scope, [content]);
      if (saved === undefined) throw new Error("The transaction was not kept");
      return done(savedTransaction(saved));
    }
    const existing = await this.repository.getTransaction(audience.scope, input.transactionId);
    if (existing === null || existing.cashbookId !== input.cashbookId)
    {
      return refuse("There is no such transaction.");
    }
    if (existing.origin === "APPLICATION")
    {
      return refuse(applicationTransactionRefusal);
    }
    const changed: FinanceTransaction = { ...content, id: existing.id, createdById: existing.createdById };
    await this.repository.updateTransaction(audience.scope, changed);
    return done(savedTransaction(changed));
  }

  async deleteTransaction(audience: CashbookAudience, transactionId: string): Promise<Outcome<null>>
  {
    const found = await this.openTransaction(audience, transactionId);
    if (!found.ok) return found;
    if (found.value.origin === "APPLICATION") return refuse(applicationTransactionRefusal);
    const receipts = await this.repository.listReceipts(audience.scope, [transactionId]);
    // The files first: the rows keep the keys until the files are gone, so a failure leaves something to retry.
    await this.storage.delete(receipts.map(({ storageKey }) => storageKey));
    await this.repository.deleteTransaction(audience.scope, transactionId);
    return done(null);
  }

  /** A person may change only the category of what the application sent: its amount and date change through the application. */
  async changeCategory(
    audience: CashbookAudience,
    transactionId: string,
    categoryAccountId: string,
  ): Promise<Outcome<FinanceTransaction>>
  {
    const found = await this.openTransaction(audience, transactionId);
    if (!found.ok) return found;
    const transaction = found.value;
    const accounts = await accountsOf(this.repository, audience.scope, transaction.cashbookId);
    const category = accounts.get(categoryAccountId);
    if (category === undefined) return refuse(accountNotFound);
    const from = transaction.fromAccountId === null ? undefined : accounts.get(transaction.fromAccountId);
    const to = transaction.toAccountId === null ? undefined : accounts.get(transaction.toAccountId);
    const side = from?.kind === "INCOME" || from?.kind === "EXPENSE"
      ? "from"
      : to?.kind === "INCOME" || to?.kind === "EXPENSE"
      ? "to"
      : null;
    if (side === null) return refuse("This transaction has no category to change.");
    const current = side === "from" ? from : to;
    if (category.kind !== current?.kind)
    {
      return refuse("The new category must be of the same kind as the current one.");
    }
    const changed: FinanceTransaction = side === "from"
      ? { ...transaction, fromAccountId: category.id }
      : { ...transaction, toAccountId: category.id };
    await this.repository.updateTransaction(audience.scope, changed);
    return done(changed);
  }

  async recordInstallments(
    audience: CashbookAudience,
    input: InstallmentsInput,
  ): Promise<Outcome<readonly FinanceTransaction[]>>
  {
    const cashbook = await openCashbook(this.repository, audience, input.cashbookId);
    if (!cashbook.ok) return cashbook;
    if (input.count < 2 || input.count > maximumInstallments)
    {
      return refuse(`Installments are from 2 to ${String(maximumInstallments)}.`);
    }
    const accounts = await accountsOf(this.repository, audience.scope, input.cashbookId);
    const card = accounts.get(input.cardAccountId);
    const category = accounts.get(input.categoryAccountId);
    if (card === undefined || category === undefined) return refuse(accountNotFound);
    if (card.kind !== "DEBT" || card.cardClosingDay === null || card.cardDueDay === null)
    {
      return refuse("Installments go on a card with its closing day and due day.");
    }
    if (category.kind !== "EXPENSE")
    {
      return refuse("Installments are an expense: choose an expense category.");
    }
    return done(
      await this.repository.insertTransactions(
        audience.scope,
        scheduledInstallments({
          cashbookId: input.cashbookId,
          cardAccountId: card.id,
          categoryAccountId: category.id,
          purchaseDate: input.purchaseDate,
          firstBillDueDate: billDueDateFor(input.purchaseDate, card.cardClosingDay, card.cardDueDay),
          installmentCents: input.installmentCents,
          count: input.count,
          description: input.description,
          tags: input.tags,
          createdById: audience.actorId,
        }),
      ),
    );
  }

  /** A bill paid becomes a recorded expense, on the day it was paid. */
  async payBill(
    audience: CashbookAudience,
    transactionId: string,
    paidDate: string,
  ): Promise<Outcome<FinanceTransaction>>
  {
    const found = await this.openTransaction(audience, transactionId);
    if (!found.ok) return found;
    if (found.value.origin === "APPLICATION") return refuse(applicationTransactionRefusal);
    if (found.value.status !== "SCHEDULED") return refuse("Only a scheduled bill is paid.");
    const paid: FinanceTransaction = { ...found.value, status: "RECORDED", date: paidDate };
    await this.repository.updateTransaction(audience.scope, paid);
    return done(paid);
  }

  async findTransactions(
    audience: CashbookAudience,
    query: TransactionQuery,
  ): Promise<Outcome<readonly FinanceTransaction[]>>
  {
    const cashbook = await openCashbook(this.repository, audience, query.cashbookId);
    if (!cashbook.ok) return cashbook;
    return done(
      await this.repository.findTransactions(audience.scope, query.cashbookId, {
        ...query.period,
        ...(query.statuses === undefined ? {} : { statuses: query.statuses }),
        ...(query.accountId === undefined ? {} : { accountId: query.accountId }),
        ...(query.text === undefined ? {} : { text: query.text }),
        limit: query.limit,
      }),
    );
  }

  async attachReceipt(audience: CashbookAudience, input: ReceiptInput): Promise<Outcome<Receipt>>
  {
    const found = await this.openTransaction(audience, input.transactionId);
    if (!found.ok) return found;
    if (input.content.length === 0 || input.content.length > receiptLimitBytes)
    {
      return refuse(`A receipt file has from 1 byte to ${String(receiptLimitBytes)} bytes.`);
    }
    const storageKey = [
      audience.scope.applicationId,
      audience.scope.tenantId,
      input.transactionId,
      randomUUID(),
    ]
      .map(encodeURIComponent).join("/");
    await this.storage.put(storageKey, input.content, input.contentType);
    try
    {
      return done(
        await this.repository.addReceipt(audience.scope, {
          transactionId: input.transactionId,
          fileName: input.fileName,
          contentType: input.contentType,
          sizeBytes: input.content.length,
          storageKey,
          readAmountCents: input.readAmountCents ?? null,
          readDate: input.readDate ?? null,
          readMerchant: input.readMerchant ?? null,
        }),
      );
    }
    catch (error)
    {
      await this.storage.delete([storageKey]);
      throw error;
    }
  }

  async balances(
    audience: CashbookAudience,
    cashbookId: string,
    period: Period,
  ): Promise<Outcome<BalancesAnswer>>
  {
    const cashbook = await openCashbook(this.repository, audience, cashbookId);
    if (!cashbook.ok) return cashbook;
    const accounts = await accountsOf(this.repository, audience.scope, cashbookId);
    const flows = await this.repository.flows(audience.scope, cashbookId, period);
    return done({ cashbook: cashbook.value, balances: balancesOf(accounts.values(), flows) });
  }

  /** Income and expenses by category for a month; a subcategory is counted in its category. */
  async monthlySummary(
    audience: CashbookAudience,
    cashbookId: string,
    month: string,
  ): Promise<Outcome<MonthlySummary>>
  {
    const answer = await this.balances(audience, cashbookId, {
      from: firstDayOfMonth(month),
      to: lastDayOfMonth(month),
    });
    if (!answer.ok) return answer;
    const categories = answer.value.balances.filter(({ account }) =>
      account.kind === "INCOME" || account.kind === "EXPENSE"
    );
    return done({
      month,
      currency: answer.value.cashbook.currency,
      income: categoryTotals(categories, "INCOME"),
      expenses: categoryTotals(categories, "EXPENSE"),
    });
  }

  /**
   * The monthly summary is offered once, at the end of the first month with transactions. Accepting it becomes a monthly
   * recurring Reminder, which is the Runtime's to create; the offer is kept as made, so it is never made again.
   */
  async offerMonthlySummary(audience: CashbookAudience, cashbookId: string): Promise<Outcome<SummaryOffer>>
  {
    const cashbook = await openCashbook(this.repository, audience, cashbookId);
    if (!cashbook.ok) return cashbook;
    const first = await this.repository.firstRecordedDate(audience.scope, cashbookId);
    if (first === null) return done({ offered: false });
    const month = monthOf(first);
    const today = this.now().toISOString().slice(0, 10);
    if (today < lastDayOfMonth(month)) return done({ offered: false });
    if (!(await this.repository.markSummaryOffered(audience.scope, cashbookId, this.now())))
    {
      return done({ offered: false });
    }
    return done({ offered: true, month });
  }

  /**
   * The cashbook's transactions of a period as an Excel file, with the files of their receipts to go beside it in one
   * archive. When the files together pass the limit, the person is asked for a shorter period.
   */
  async export(
    audience: CashbookAudience,
    cashbookId: string,
    period: Period,
    locale: string,
    limitBytes: number,
  ): Promise<Outcome<CashbookExport>>
  {
    const cashbook = await openCashbook(this.repository, audience, cashbookId);
    if (!cashbook.ok) return cashbook;
    const transactions = await this.repository.findTransactions(audience.scope, cashbookId, {
      ...period,
      statuses: ["RECORDED", "SCHEDULED", "DRAFT"],
      limit: exportLimit,
    });
    const accounts = await accountsOf(this.repository, audience.scope, cashbookId);
    const receipts = await this.repository.listReceipts(audience.scope, transactions.map(({ id }) => id));
    // The sizes are known before any file is read, so a period too large costs nothing but the question.
    const receiptBytes = receipts.reduce((total, { sizeBytes }) => total + sizeBytes, 0);
    if (receiptBytes > limitBytes)
    {
      return refuse(periodTooLargeRefusal);
    }
    const bytes = await this.spreadsheets.write(
      transactionsSheet(cashbook.value, transactions, accounts, receipts, locale),
    );
    const spreadsheet: ExportedFile = {
      fileName: spreadsheetFileName(cashbook.value),
      contentType: xlsxContentType,
      bytes,
    };
    if (receiptBytes + spreadsheet.bytes.length > limitBytes)
    {
      return refuse(periodTooLargeRefusal);
    }
    const files: ExportFile[] = [];
    for (const receipt of receipts)
    {
      const bytes = await this.storage.get(receipt.storageKey);
      if (bytes !== null) files.push({ path: receiptArchivePath(receipt), bytes });
    }
    return done({ spreadsheet, receiptFiles: files });
  }

  /** A receipt's file, for someone whose call opens the cashbook of its transaction. */
  async openReceipt(audience: CashbookAudience, receiptId: string): Promise<Outcome<ReceiptFile>>
  {
    const receipt = await this.repository.getReceipt(audience.scope, receiptId);
    if (receipt === null) return refuse("There is no such receipt.");
    const transaction = await this.openTransaction(audience, receipt.transactionId);
    if (!transaction.ok) return refuse("There is no such receipt.");
    const bytes = await this.storage.get(receipt.storageKey);
    return bytes === null ? refuse("There is no such receipt.") : done({ receipt, bytes });
  }

  private async openTransaction(
    audience: CashbookAudience,
    transactionId: string,
  ): Promise<Outcome<FinanceTransaction>>
  {
    const transaction = await this.repository.getTransaction(audience.scope, transactionId);
    if (transaction === null) return refuse("There is no such transaction.");
    const cashbook = await openCashbook(this.repository, audience, transaction.cashbookId);
    if (!cashbook.ok) return refuse("There is no such transaction.");
    return done(transaction);
  }
}

export const applicationTransactionRefusal =
  "The application sent this one: only its category may change here. Its amount and date change through the application.";

export const exportLimit = 5000;

export interface CategoryTotal
{
  readonly category: FinanceAccount;
  readonly totalCents: number;
  readonly subcategories: readonly AccountBalance[];
}

export interface MonthlySummary
{
  readonly month: string;
  readonly currency: string;
  readonly income: readonly CategoryTotal[];
  readonly expenses: readonly CategoryTotal[];
}

export interface SummaryOffer
{
  readonly offered: boolean;
  readonly month?: string;
}

/** A receipt with its file. */
export interface ReceiptFile
{
  readonly receipt: Receipt;
  readonly bytes: Uint8Array;
}

/** A file to go in the archive of an export. */
export interface ExportFile
{
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface CashbookExport
{
  readonly spreadsheet: ExportedFile;
  readonly receiptFiles: readonly ExportFile[];
}

/** The most a receipt's file may have. */
export const receiptLimitBytes = 10 * 1024 * 1024;

function savedTransaction(transaction: FinanceTransaction): SavedTransaction
{
  return {
    transaction,
    needsReminder: transaction.status === "SCHEDULED" && transaction.reminderId === null
      && transaction.billDueDate === null,
  };
}

function categoryTotals(
  balances: readonly AccountBalance[],
  kind: FinanceAccountKind,
): readonly CategoryTotal[]
{
  const ofKind = balances.filter(({ account }) => account.kind === kind);
  return ofKind.filter(({ account }) => account.parentAccountId === null).map(({ account, amountCents }) =>
  {
    const subcategories = ofKind.filter(({ account: child }) => child.parentAccountId === account.id);
    return {
      category: account,
      totalCents: subcategories.reduce((total, child) => total + child.amountCents, amountCents),
      subcategories,
    };
  }).filter((total) => total.totalCents !== 0 || total.subcategories.length > 0);
}

/** A category found by its name, or made with that name: accounts are created as needed. */
export async function saveAccountIn(
  repository: IFinanceRepository,
  scope: CashbookAudience["scope"],
  input: SaveAccountInput,
): Promise<Outcome<FinanceAccount>>
{
  const accounts = await accountsOf(repository, scope, input.cashbookId);
  const parent = input.parentAccountId === undefined ? undefined : accounts.get(input.parentAccountId);
  if (input.parentAccountId !== undefined && parent === undefined) return refuse(accountNotFound);
  if (parent !== undefined && (parent.kind !== input.kind || parent.parentAccountId !== null))
  {
    return refuse("A subcategory belongs to a category of its own kind, and has no subcategory of its own.");
  }
  if ((input.cardClosingDay === undefined) !== (input.cardDueDay === undefined))
  {
    return refuse("A card has both its closing day and its due day.");
  }
  if (input.cardClosingDay !== undefined && input.kind !== "DEBT")
  {
    return refuse("Only a card has bill days.");
  }
  const same = [...accounts.values()].find((account) =>
    account.name.toLowerCase() === input.name.toLowerCase()
    && account.parentAccountId === (parent?.id ?? null)
  );
  if (same !== undefined)
  {
    if (input.cardClosingDay !== undefined && input.cardDueDay !== undefined && same.kind === "DEBT")
    {
      const updated: FinanceAccount = {
        ...same,
        cardClosingDay: input.cardClosingDay,
        cardDueDay: input.cardDueDay,
      };
      await repository.updateAccount(scope, updated);
      return done(updated);
    }
    return done(same);
  }
  return done(
    await repository.createAccount(scope, {
      cashbookId: input.cashbookId,
      name: input.name,
      kind: input.kind,
      parentAccountId: parent?.id ?? null,
      cardClosingDay: input.cardClosingDay ?? null,
      cardDueDay: input.cardDueDay ?? null,
    }),
  );
}
