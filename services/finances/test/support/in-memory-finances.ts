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
  CashbookOwners,
  ChangeDecision,
  ChangeSaved,
  FinanceScope,
  FinanceTenantScope,
  IFinanceRepository,
  Period,
  PlatformTransactionSaved,
  RefundDecision,
  RefundSaved,
  TransactionFilter,
} from "../../src/domain/repositories/finance/i-finance-repository.ts";
import { opens } from "../../src/domain/services/finance/cashbook-audience.ts";

interface Agent
{
  readonly platformId: string;
  readonly tenantId: string;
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
 * The repository's contract kept in memory, keyed by the platform, the customer and the agent together, so a test of what the door
 * and the tools do needs no database. What a test of the store proves is proved against PostgreSQL instead.
 */
export class InMemoryFinances implements IFinanceRepository
{
  private readonly agents = new Map<string, Agent>();

  /** Every agent the store holds under the platform and the customer of the scope. */
  private agentsOfTenant(scope: FinanceTenantScope): readonly Agent[]
  {
    return [...this.agents.values()].filter((agent) =>
      agent.platformId === scope.platformId && agent.tenantId === scope.tenantId
    );
  }

  private agent(scope: FinanceScope): Agent
  {
    const key = JSON.stringify([scope.platformId, scope.tenantId, scope.agentId]);
    const found = this.agents.get(key);
    if (found !== undefined) return found;
    const created: Agent = {
      platformId: scope.platformId,
      tenantId: scope.tenantId,
      cashbooks: [],
      accounts: [],
      transactions: [],
      receipts: [],
      offered: new Set(),
    };
    this.agents.set(key, created);
    return created;
  }

  listCashbooks(scope: FinanceScope, owners: CashbookOwners): Promise<readonly Cashbook[]>
  {
    return Promise.resolve(this.agent(scope).cashbooks.filter((cashbook) => opens(owners, cashbook)));
  }

  getCashbook(scope: FinanceScope, cashbookId: string): Promise<Cashbook | null>
  {
    return Promise.resolve(this.agent(scope).cashbooks.find(({ id }) => id === cashbookId) ?? null);
  }

  findCashbook(
    scope: FinanceScope,
    ownerKind: CashbookOwnerKind,
    ownerId: string | null,
    name: string,
  ): Promise<Cashbook | null>
  {
    return Promise.resolve(
      this.agent(scope).cashbooks.find((cashbook) =>
        cashbook.ownerKind === ownerKind && cashbook.ownerId === ownerId
        && cashbook.name.toLowerCase() === name.toLowerCase()
      ) ?? null,
    );
  }

  createCashbook(scope: FinanceScope, cashbook: NewCashbook): Promise<Cashbook>
  {
    const created: Cashbook = { ...cashbook, id: randomUUID(), createdAt: new Date() };
    this.agent(scope).cashbooks.push(created);
    return Promise.resolve(created);
  }

  listAccounts(scope: FinanceScope, cashbookId: string): Promise<readonly FinanceAccount[]>
  {
    return Promise.resolve(
      this.agent(scope).accounts.filter((account) => account.cashbookId === cashbookId),
    );
  }

  createAccount(scope: FinanceScope, account: NewFinanceAccount): Promise<FinanceAccount>
  {
    const created: FinanceAccount = { ...account, id: randomUUID(), archived: false };
    this.agent(scope).accounts.push(created);
    return Promise.resolve(created);
  }

  updateAccount(scope: FinanceScope, account: FinanceAccount): Promise<void>
  {
    const accounts = this.agent(scope).accounts;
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
    this.agent(scope).transactions.push(...created);
    return Promise.resolve(created);
  }

  savePlatformTransaction(
    scope: FinanceScope,
    transaction: NewFinanceTransaction,
  ): Promise<PlatformTransactionSaved>
  {
    const existing = this.agent(scope).transactions.find(({ externalId }) =>
      externalId !== null && externalId === transaction.externalId
    );
    if (existing !== undefined) return Promise.resolve({ transaction: existing, created: false });
    const created: FinanceTransaction = { ...transaction, id: randomUUID() };
    this.agent(scope).transactions.push(created);
    return Promise.resolve({ transaction: created, created: true });
  }

  saveRefund(
    scope: FinanceScope,
    originalExternalId: string,
    refundExternalId: string,
    decide: (original: FinanceTransaction | null, refunds: readonly FinanceTransaction[]) => RefundDecision,
  ): Promise<RefundSaved>
  {
    const transactions = this.agent(scope).transactions;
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
    const transactions = this.agent(scope).transactions;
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
    return Promise.resolve(this.agent(scope).transactions.find(({ id }) => id === transactionId) ?? null);
  }

  findByExternalId(scope: FinanceScope, externalId: string): Promise<FinanceTransaction | null>
  {
    return Promise.resolve(
      this.agent(scope).transactions.find((found) => found.externalId === externalId) ?? null,
    );
  }

  updateTransaction(scope: FinanceScope, changed: FinanceTransaction): Promise<void>
  {
    const transactions = this.agent(scope).transactions;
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
    const agent = this.agent(scope);
    const index = agent.transactions.findIndex(({ id }) => id === transactionId);
    if (index >= 0) agent.transactions.splice(index, 1);
    const kept = agent.receipts.filter((receipt) => receipt.transactionId !== transactionId);
    agent.receipts.splice(0, agent.receipts.length, ...kept);
    return Promise.resolve();
  }

  findTransactions(
    scope: FinanceScope,
    cashbookId: string,
    filter: TransactionFilter,
  ): Promise<readonly FinanceTransaction[]>
  {
    return Promise.resolve(
      this.agent(scope).transactions.filter((transaction) =>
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
      const transaction of this.agent(scope).transactions.filter((candidate) =>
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
    const dates = this.agent(scope).transactions.filter((transaction) =>
      transaction.cashbookId === cashbookId && transaction.status === "RECORDED"
    ).map(({ date }) => date).sort();
    return Promise.resolve(dates[0] ?? null);
  }

  markSummaryOffered(scope: FinanceScope, cashbookId: string): Promise<boolean>
  {
    const offered = this.agent(scope).offered;
    if (offered.has(cashbookId)) return Promise.resolve(false);
    offered.add(cashbookId);
    return Promise.resolve(true);
  }

  addReceipt(scope: FinanceScope, receipt: NewReceipt): Promise<Receipt>
  {
    const created: Receipt = { ...receipt, id: randomUUID() };
    this.agent(scope).receipts.push(created);
    return Promise.resolve(created);
  }

  listReceipts(scope: FinanceScope, transactionIds: readonly string[]): Promise<readonly Receipt[]>
  {
    return Promise.resolve(
      this.agent(scope).receipts.filter(({ transactionId }) => transactionIds.includes(transactionId)),
    );
  }

  getReceipt(scope: FinanceScope, receiptId: string): Promise<Receipt | null>
  {
    return Promise.resolve(this.agent(scope).receipts.find(({ id }) => id === receiptId) ?? null);
  }

  receiptKeysOfPerson(scope: FinanceScope, personId: string): Promise<readonly string[]>
  {
    return Promise.resolve(
      this.keysOf(
        this.agent(scope),
        (cashbook) => cashbook.ownerKind === "PERSON" && cashbook.ownerId === personId,
      ),
    );
  }

  receiptKeysOfGroup(scope: FinanceScope, groupId: string): Promise<readonly string[]>
  {
    return Promise.resolve(
      this.keysOf(
        this.agent(scope),
        (cashbook) => cashbook.ownerKind === "GROUP" && cashbook.ownerId === groupId,
      ),
    );
  }

  erasePerson(scope: FinanceScope, personId: string): Promise<void>
  {
    const agent = this.agent(scope);
    this.removeCashbooks(
      agent,
      (cashbook) => cashbook.ownerKind === "PERSON" && cashbook.ownerId === personId,
    );
    agent.transactions.forEach((transaction, index) =>
    {
      if (transaction.createdById === personId)
      {
        agent.transactions[index] = { ...transaction, createdById: null };
      }
    });
    return Promise.resolve();
  }

  eraseGroup(scope: FinanceScope, groupId: string): Promise<void>
  {
    this.removeCashbooks(
      this.agent(scope),
      (cashbook) => cashbook.ownerKind === "GROUP" && cashbook.ownerId === groupId,
    );
    return Promise.resolve();
  }

  receiptKeysOfAgent(scope: FinanceScope): Promise<readonly string[]>
  {
    return Promise.resolve(this.keysOf(this.agent(scope), () => true));
  }

  eraseAgent(scope: FinanceScope): Promise<void>
  {
    this.removeCashbooks(this.agent(scope), () => true);
    return Promise.resolve();
  }

  receiptKeysOfTenant(scope: FinanceTenantScope): Promise<readonly string[]>
  {
    return Promise.resolve(this.agentsOfTenant(scope).flatMap((agent) => this.keysOf(agent, () => true)));
  }

  eraseTenant(scope: FinanceTenantScope): Promise<void>
  {
    for (const agent of this.agentsOfTenant(scope)) this.removeCashbooks(agent, () => true);
    return Promise.resolve();
  }

  private keysOf(agent: Agent, goes: (cashbook: Cashbook) => boolean): readonly string[]
  {
    const ids = new Set(agent.cashbooks.filter(goes).map(({ id }) => id));
    const transactionIds = new Set(
      agent.transactions.filter(({ cashbookId }) => ids.has(cashbookId)).map(({ id }) => id),
    );
    return agent.receipts.filter(({ transactionId }) => transactionIds.has(transactionId)).map(
      ({ storageKey }) => storageKey,
    );
  }

  private removeCashbooks(agent: Agent, goes: (cashbook: Cashbook) => boolean): void
  {
    const ids = new Set(agent.cashbooks.filter(goes).map(({ id }) => id));
    const transactionIds = new Set(
      agent.transactions.filter(({ cashbookId }) => ids.has(cashbookId)).map(({ id }) => id),
    );
    const keep = <Item>(items: Item[], stays: (item: Item) => boolean): void =>
    {
      items.splice(0, items.length, ...items.filter(stays));
    };
    keep(agent.receipts, ({ transactionId }) => !transactionIds.has(transactionId));
    keep(agent.transactions, ({ cashbookId }) => !ids.has(cashbookId));
    keep(agent.accounts, ({ cashbookId }) => !ids.has(cashbookId));
    keep(agent.cashbooks, ({ id }) => !ids.has(id));
  }
}
