import { randomUUID } from "node:crypto";
import type { Cashbook, CashbookOwnerKind, NewCashbook } from "../../src/domain/entities/finance/cashbook.ts";
import type { FinanceAccount, NewFinanceAccount } from "../../src/domain/entities/finance/finance-account.ts";
import type {
  FinanceTransaction,
  NewFinanceTransaction,
  NewReceipt,
  Receipt,
} from "../../src/domain/entities/finance/finance-transaction.ts";
import type {
  AccountFlow,
  ApplicationTransactionSaved,
  CashbookOwners,
  ChangeDecision,
  ChangeSaved,
  FinanceScope,
  IFinanceRepository,
  Period,
  RefundDecision,
  RefundSaved,
  TransactionFilter,
} from "../../src/domain/repositories/finance/i-finance-repository.ts";
import { opens } from "../../src/domain/services/finance/cashbook-audience.ts";

interface Tenant
{
  readonly cashbooks: Cashbook[];
  readonly accounts: FinanceAccount[];
  readonly transactions: FinanceTransaction[];
  readonly receipts: Receipt[];
  readonly offered: Set<string>;
}

interface MutableFlow
{
  inCents: number;
  outCents: number;
}

/**
 * The repository's contract kept in memory, keyed by the application and the tenant together, so a test of what the door
 * and the tools do needs no database. What a test of the store proves is proved against PostgreSQL instead.
 */
export class InMemoryFinances implements IFinanceRepository
{
  private readonly tenants = new Map<string, Tenant>();

  private tenant(scope: FinanceScope): Tenant
  {
    const key = JSON.stringify([scope.applicationId, scope.tenantId]);
    const found = this.tenants.get(key);
    if (found !== undefined) return found;
    const created: Tenant = {
      cashbooks: [],
      accounts: [],
      transactions: [],
      receipts: [],
      offered: new Set(),
    };
    this.tenants.set(key, created);
    return created;
  }

  listCashbooks(scope: FinanceScope, owners: CashbookOwners): Promise<readonly Cashbook[]>
  {
    return Promise.resolve(this.tenant(scope).cashbooks.filter((cashbook) => opens(owners, cashbook)));
  }

  getCashbook(scope: FinanceScope, cashbookId: string): Promise<Cashbook | null>
  {
    return Promise.resolve(this.tenant(scope).cashbooks.find(({ id }) => id === cashbookId) ?? null);
  }

  findCashbook(
    scope: FinanceScope,
    ownerKind: CashbookOwnerKind,
    ownerId: string | null,
    name: string,
  ): Promise<Cashbook | null>
  {
    return Promise.resolve(
      this.tenant(scope).cashbooks.find((cashbook) =>
        cashbook.ownerKind === ownerKind && cashbook.ownerId === ownerId
        && cashbook.name.toLowerCase() === name.toLowerCase()
      ) ?? null,
    );
  }

  createCashbook(scope: FinanceScope, cashbook: NewCashbook): Promise<Cashbook>
  {
    const created: Cashbook = { ...cashbook, id: randomUUID(), createdAt: new Date() };
    this.tenant(scope).cashbooks.push(created);
    return Promise.resolve(created);
  }

  listAccounts(scope: FinanceScope, cashbookId: string): Promise<readonly FinanceAccount[]>
  {
    return Promise.resolve(
      this.tenant(scope).accounts.filter((account) => account.cashbookId === cashbookId),
    );
  }

  createAccount(scope: FinanceScope, account: NewFinanceAccount): Promise<FinanceAccount>
  {
    const created: FinanceAccount = { ...account, id: randomUUID(), archived: false };
    this.tenant(scope).accounts.push(created);
    return Promise.resolve(created);
  }

  updateAccount(scope: FinanceScope, account: FinanceAccount): Promise<void>
  {
    const accounts = this.tenant(scope).accounts;
    const index = accounts.findIndex(({ id }) => id === account.id);
    if (index >= 0) accounts[index] = account;
    return Promise.resolve();
  }

  insertTransactions(
    scope: FinanceScope,
    transactions: readonly NewFinanceTransaction[],
  ): Promise<readonly FinanceTransaction[]>
  {
    const created = transactions.map((transaction): FinanceTransaction => ({
      ...transaction,
      id: randomUUID(),
    }));
    this.tenant(scope).transactions.push(...created);
    return Promise.resolve(created);
  }

  saveApplicationTransaction(
    scope: FinanceScope,
    transaction: NewFinanceTransaction,
  ): Promise<ApplicationTransactionSaved>
  {
    const existing = this.tenant(scope).transactions.find(({ externalId }) =>
      externalId !== null && externalId === transaction.externalId
    );
    if (existing !== undefined) return Promise.resolve({ transaction: existing, created: false });
    const created: FinanceTransaction = { ...transaction, id: randomUUID() };
    this.tenant(scope).transactions.push(created);
    return Promise.resolve({ transaction: created, created: true });
  }

  saveRefund(
    scope: FinanceScope,
    originalExternalId: string,
    refundExternalId: string,
    decide: (original: FinanceTransaction | null, refunds: readonly FinanceTransaction[]) => RefundDecision,
  ): Promise<RefundSaved>
  {
    const transactions = this.tenant(scope).transactions;
    const again = transactions.find(({ externalId }) => externalId === refundExternalId);
    if (again !== undefined) return Promise.resolve({ kind: "SAVED", transaction: again, created: false });
    const original = transactions.find(({ externalId }) => externalId === originalExternalId) ?? null;
    const decision = decide(
      original,
      original === null ? [] : transactions.filter(({ refundOfId }) => refundOfId === original.id),
    );
    if (decision.kind === "REFUSED") return Promise.resolve(decision);
    const created: FinanceTransaction = { ...decision.transaction, id: randomUUID() };
    transactions.push(created);
    return Promise.resolve({ kind: "SAVED", transaction: created, created: true });
  }

  changeSent(
    scope: FinanceScope,
    externalId: string,
    decide: (found: FinanceTransaction | null, refunds: readonly FinanceTransaction[]) => ChangeDecision,
  ): Promise<ChangeSaved>
  {
    const transactions = this.tenant(scope).transactions;
    const found = transactions.find((candidate) => candidate.externalId === externalId) ?? null;
    const decision = decide(
      found,
      found === null ? [] : transactions.filter(({ refundOfId }) => refundOfId === found.id),
    );
    if (decision.kind === "REFUSED") return Promise.resolve(decision);
    const index = transactions.findIndex(({ id }) => id === decision.transaction.id);
    if (index >= 0) transactions[index] = decision.transaction;
    return Promise.resolve({ kind: "SAVED", transaction: decision.transaction });
  }

  getTransaction(scope: FinanceScope, transactionId: string): Promise<FinanceTransaction | null>
  {
    return Promise.resolve(this.tenant(scope).transactions.find(({ id }) => id === transactionId) ?? null);
  }

  findByExternalId(scope: FinanceScope, externalId: string): Promise<FinanceTransaction | null>
  {
    return Promise.resolve(
      this.tenant(scope).transactions.find((found) => found.externalId === externalId) ?? null,
    );
  }

  updateTransaction(scope: FinanceScope, changed: FinanceTransaction): Promise<void>
  {
    const transactions = this.tenant(scope).transactions;
    const index = transactions.findIndex(({ id }) => id === changed.id);
    if (index >= 0) transactions[index] = changed;
    return Promise.resolve();
  }

  async applyCardBill(
    scope: FinanceScope,
    inserts: readonly NewFinanceTransaction[],
    recordIds: readonly string[],
    billDueDate: string,
  ): Promise<readonly FinanceTransaction[]>
  {
    const recorded: FinanceTransaction[] = [];
    for (const id of recordIds)
    {
      const found = await this.getTransaction(scope, id);
      if (found?.status !== "SCHEDULED") continue;
      const changed: FinanceTransaction = { ...found, status: "RECORDED", billDueDate };
      await this.updateTransaction(scope, changed);
      recorded.push(changed);
    }
    return [...recorded, ...await this.insertTransactions(scope, inserts)];
  }

  deleteTransaction(scope: FinanceScope, transactionId: string): Promise<void>
  {
    const tenant = this.tenant(scope);
    const index = tenant.transactions.findIndex(({ id }) => id === transactionId);
    if (index >= 0) tenant.transactions.splice(index, 1);
    const kept = tenant.receipts.filter((receipt) => receipt.transactionId !== transactionId);
    tenant.receipts.splice(0, tenant.receipts.length, ...kept);
    return Promise.resolve();
  }

  findTransactions(
    scope: FinanceScope,
    cashbookId: string,
    filter: TransactionFilter,
  ): Promise<readonly FinanceTransaction[]>
  {
    return Promise.resolve(
      this.tenant(scope).transactions.filter((transaction) =>
        transaction.cashbookId === cashbookId
        && (filter.from === undefined || transaction.date >= filter.from)
        && (filter.to === undefined || transaction.date <= filter.to)
        && (filter.statuses === undefined || filter.statuses.includes(transaction.status))
        && (filter.accountId === undefined
          || transaction.fromAccountId === filter.accountId || transaction.toAccountId === filter.accountId)
        && (filter.billDueFrom === undefined
          || (transaction.billDueDate !== null && transaction.billDueDate >= filter.billDueFrom))
        && (filter.billDueTo === undefined
          || (transaction.billDueDate !== null && transaction.billDueDate <= filter.billDueTo))
        && (filter.text === undefined
          || transaction.description.toLowerCase().includes(filter.text.toLowerCase()))
      ).sort((first, second) => second.date.localeCompare(first.date)).slice(0, filter.limit),
    );
  }

  flows(scope: FinanceScope, cashbookId: string, period: Period): Promise<readonly AccountFlow[]>
  {
    const flows = new Map<string, MutableFlow>();
    const flow = (accountId: string): MutableFlow =>
    {
      const found = flows.get(accountId) ?? { inCents: 0, outCents: 0 };
      flows.set(accountId, found);
      return found;
    };
    for (
      const transaction of this.tenant(scope).transactions.filter((candidate) =>
        candidate.cashbookId === cashbookId && candidate.status === "RECORDED"
        && (period.from === undefined || candidate.date >= period.from)
        && (period.to === undefined || candidate.date <= period.to)
      )
    )
    {
      if (transaction.toAccountId !== null) flow(transaction.toAccountId).inCents += transaction.amountCents;
      if (transaction.fromAccountId !== null)
      {
        flow(transaction.fromAccountId).outCents += transaction.amountCents;
      }
    }
    return Promise.resolve([...flows].map(([accountId, amounts]) => ({ accountId, ...amounts })));
  }

  firstRecordedDate(scope: FinanceScope, cashbookId: string): Promise<string | null>
  {
    const dates = this.tenant(scope).transactions.filter((transaction) =>
      transaction.cashbookId === cashbookId && transaction.status === "RECORDED"
    ).map(({ date }) => date).sort();
    return Promise.resolve(dates[0] ?? null);
  }

  markSummaryOffered(scope: FinanceScope, cashbookId: string): Promise<boolean>
  {
    const offered = this.tenant(scope).offered;
    if (offered.has(cashbookId)) return Promise.resolve(false);
    offered.add(cashbookId);
    return Promise.resolve(true);
  }

  addReceipt(scope: FinanceScope, receipt: NewReceipt): Promise<Receipt>
  {
    const created: Receipt = { ...receipt, id: randomUUID() };
    this.tenant(scope).receipts.push(created);
    return Promise.resolve(created);
  }

  listReceipts(scope: FinanceScope, transactionIds: readonly string[]): Promise<readonly Receipt[]>
  {
    return Promise.resolve(
      this.tenant(scope).receipts.filter(({ transactionId }) => transactionIds.includes(transactionId)),
    );
  }

  getReceipt(scope: FinanceScope, receiptId: string): Promise<Receipt | null>
  {
    return Promise.resolve(this.tenant(scope).receipts.find(({ id }) => id === receiptId) ?? null);
  }

  receiptKeysOfPerson(scope: FinanceScope, personId: string): Promise<readonly string[]>
  {
    return Promise.resolve(
      this.keysOf(
        this.tenant(scope),
        (cashbook) => cashbook.ownerKind === "PERSON" && cashbook.ownerId === personId,
      ),
    );
  }

  receiptKeysOfGroup(scope: FinanceScope, groupId: string): Promise<readonly string[]>
  {
    return Promise.resolve(
      this.keysOf(
        this.tenant(scope),
        (cashbook) => cashbook.ownerKind === "GROUP" && cashbook.ownerId === groupId,
      ),
    );
  }

  erasePerson(scope: FinanceScope, personId: string): Promise<void>
  {
    const tenant = this.tenant(scope);
    this.removeCashbooks(
      tenant,
      (cashbook) => cashbook.ownerKind === "PERSON" && cashbook.ownerId === personId,
    );
    tenant.transactions.forEach((transaction, index) =>
    {
      if (transaction.createdById === personId)
      {
        tenant.transactions[index] = { ...transaction, createdById: null };
      }
    });
    return Promise.resolve();
  }

  eraseGroup(scope: FinanceScope, groupId: string): Promise<void>
  {
    this.removeCashbooks(
      this.tenant(scope),
      (cashbook) => cashbook.ownerKind === "GROUP" && cashbook.ownerId === groupId,
    );
    return Promise.resolve();
  }

  private keysOf(tenant: Tenant, goes: (cashbook: Cashbook) => boolean): readonly string[]
  {
    const ids = new Set(tenant.cashbooks.filter(goes).map(({ id }) => id));
    const transactionIds = new Set(
      tenant.transactions.filter(({ cashbookId }) => ids.has(cashbookId)).map(({ id }) => id),
    );
    return tenant.receipts.filter(({ transactionId }) => transactionIds.has(transactionId)).map(
      ({ storageKey }) => storageKey,
    );
  }

  private removeCashbooks(tenant: Tenant, goes: (cashbook: Cashbook) => boolean): void
  {
    const ids = new Set(tenant.cashbooks.filter(goes).map(({ id }) => id));
    const transactionIds = new Set(
      tenant.transactions.filter(({ cashbookId }) => ids.has(cashbookId)).map(({ id }) => id),
    );
    const keep = <Item>(items: Item[], stays: (item: Item) => boolean): void =>
    {
      items.splice(0, items.length, ...items.filter(stays));
    };
    keep(tenant.receipts, ({ transactionId }) => !transactionIds.has(transactionId));
    keep(tenant.transactions, ({ cashbookId }) => !ids.has(cashbookId));
    keep(tenant.accounts, ({ cashbookId }) => !ids.has(cashbookId));
    keep(tenant.cashbooks, ({ id }) => !ids.has(id));
  }
}
