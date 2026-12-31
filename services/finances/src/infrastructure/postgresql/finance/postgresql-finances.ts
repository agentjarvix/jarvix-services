import { type Kysely, type RawBuilder, sql } from "kysely";
import { z } from "zod";
import type { Cashbook, CashbookOwnerKind, NewCashbook } from "../../../domain/entities/finance/cashbook.ts";
import type { FinanceAccount, NewFinanceAccount } from "../../../domain/entities/finance/finance-account.ts";
import type {
  FinanceTransaction,
  NewFinanceTransaction,
  NewReceipt,
  Receipt,
} from "../../../domain/entities/finance/finance-transaction.ts";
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
} from "../../../domain/repositories/finance/i-finance-repository.ts";
import { inScope } from "../agent-transaction.ts";
import type { DB } from "../generated/database.ts";

const OwnerKindSchema = z.enum(["PERSON", "GROUP", "TENANT"]);
const AccountKindSchema = z.enum(["MONEY", "DEBT", "INCOME", "EXPENSE"]);
const StatusSchema = z.enum(["DRAFT", "SCHEDULED", "RECORDED", "CANCELLED"]);
const OriginSchema = z.enum(["PERSON", "APPLICATION"]);

/** Dates are read as the local text they are, never as a moment in a time zone. */
const transactionColumns = [
  "id",
  "cashbookId",
  sql<string>`transaction_date::text`.as("date"),
  sql<string>`amount_cents::text`.as("amountCents"),
  "fromAccountId",
  "toAccountId",
  "description",
  "tags",
  "status",
  "origin",
  "externalId",
  "refundOfId",
  sql<string | null>`bill_due_date::text`.as("billDueDate"),
  "reminderId",
  "createdById",
] as const;

interface TransactionRow
{
  readonly id: string;
  readonly cashbookId: string;
  readonly date: string;
  readonly amountCents: string;
  readonly fromAccountId: string | null;
  readonly toAccountId: string | null;
  readonly description: string;
  readonly tags: readonly string[];
  readonly status: string;
  readonly origin: string;
  readonly externalId: string | null;
  readonly refundOfId: string | null;
  readonly billDueDate: string | null;
  readonly reminderId: string | null;
  readonly createdById: string | null;
}

function transactionOf(row: TransactionRow): FinanceTransaction
{
  return {
    id: row.id,
    cashbookId: row.cashbookId,
    date: row.date,
    amountCents: Number(row.amountCents),
    fromAccountId: row.fromAccountId,
    toAccountId: row.toAccountId,
    description: row.description,
    tags: row.tags,
    status: StatusSchema.parse(row.status),
    origin: OriginSchema.parse(row.origin),
    externalId: row.externalId,
    refundOfId: row.refundOfId,
    billDueDate: row.billDueDate,
    reminderId: row.reminderId,
    createdById: row.createdById,
  };
}

interface FlowRow
{
  readonly accountId: string;
  readonly inCents: string;
  readonly outCents: string;
}

interface CashbookRow
{
  readonly id: string;
  readonly ownerKind: string;
  readonly ownerId: string | null;
  readonly name: string;
  readonly currency: string;
  readonly createdAt: Date | string;
}

function cashbookOf(row: CashbookRow): Cashbook
{
  return {
    id: row.id,
    ownerKind: OwnerKindSchema.parse(row.ownerKind),
    ownerId: row.ownerId,
    name: row.name,
    currency: row.currency,
    createdAt: new Date(row.createdAt),
  };
}

interface AccountRow
{
  readonly id: string;
  readonly cashbookId: string;
  readonly name: string;
  readonly kind: string;
  readonly parentAccountId: string | null;
  readonly cardClosingDay: number | null;
  readonly cardDueDay: number | null;
  readonly archivedAt: Date | string | null;
}

function accountOf(row: AccountRow): FinanceAccount
{
  return {
    id: row.id,
    cashbookId: row.cashbookId,
    name: row.name,
    kind: AccountKindSchema.parse(row.kind),
    parentAccountId: row.parentAccountId,
    cardClosingDay: row.cardClosingDay,
    cardDueDay: row.cardDueDay,
    archived: row.archivedAt !== null,
  };
}

interface ReceiptRow
{
  readonly id: string;
  readonly transactionId: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: string;
  readonly storageKey: string;
  readonly readAmountCents: string | null;
  readonly readDate: string | null;
  readonly readMerchant: string | null;
}

function receiptOf(row: ReceiptRow): Receipt
{
  return {
    id: row.id,
    transactionId: row.transactionId,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: Number(row.sizeBytes),
    storageKey: row.storageKey,
    readAmountCents: row.readAmountCents === null ? null : Number(row.readAmountCents),
    readDate: row.readDate,
    readMerchant: row.readMerchant,
  };
}

function newTransactionValues(transaction: NewFinanceTransaction)
{
  return {
    cashbookId: transaction.cashbookId,
    transactionDate: transaction.date,
    amountCents: String(transaction.amountCents),
    fromAccountId: transaction.fromAccountId,
    toAccountId: transaction.toAccountId,
    description: transaction.description,
    tags: [...transaction.tags],
    status: transaction.status,
    origin: transaction.origin,
    externalId: transaction.externalId,
    refundOfId: transaction.refundOfId,
    billDueDate: transaction.billDueDate,
    reminderId: transaction.reminderId,
    createdById: transaction.createdById,
  };
}

/** The store of finances in PostgreSQL: every operation is one transaction that acts for the platform and agent. */
export class PostgreSqlFinances implements IFinanceRepository
{
  constructor(private readonly database: Kysely<DB>)
  {}

  listCashbooks(scope: FinanceScope, owners: CashbookOwners): Promise<readonly Cashbook[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const rows = await transaction.selectFrom("cashbook").selectAll().where((expression) =>
        expression.or([
          ...(owners.personIds.length === 0 ? [] : [
            expression.and([
              expression("ownerKind", "=", "PERSON"),
              expression("ownerId", "in", [...owners.personIds]),
            ]),
          ]),
          ...(owners.groupIds.length === 0 ? [] : [
            expression.and([
              expression("ownerKind", "=", "GROUP"),
              expression("ownerId", "in", [...owners.groupIds]),
            ]),
          ]),
          ...(owners.agent ? [expression("ownerKind", "=", "TENANT")] : []),
        ])
      ).orderBy("createdAt").orderBy("id").execute();
      return rows.map(cashbookOf);
    });
  }

  getCashbook(scope: FinanceScope, cashbookId: string): Promise<Cashbook | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("cashbook").selectAll().where("id", "=", cashbookId)
        .executeTakeFirst();
      return row === undefined ? null : cashbookOf(row);
    });
  }

  findCashbook(
    scope: FinanceScope,
    ownerKind: CashbookOwnerKind,
    ownerId: string | null,
    name: string,
  ): Promise<Cashbook | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("cashbook").selectAll().where("ownerKind", "=", ownerKind)
        .where(sql<boolean>`COALESCE(owner_id, '') = ${ownerId ?? ""}`).where(
          sql<boolean>`lower(name) = lower(${name})`,
        )
        .executeTakeFirst();
      return row === undefined ? null : cashbookOf(row);
    });
  }

  createCashbook(scope: FinanceScope, cashbook: NewCashbook): Promise<Cashbook>
  {
    return inScope(this.database, scope, async (transaction) =>
      cashbookOf(
        await transaction.insertInto("cashbook").values({
          ownerKind: cashbook.ownerKind,
          ownerId: cashbook.ownerId,
          name: cashbook.name,
          currency: cashbook.currency,
        }).returningAll().executeTakeFirstOrThrow(),
      ));
  }

  listAccounts(scope: FinanceScope, cashbookId: string): Promise<readonly FinanceAccount[]>
  {
    return inScope(
      this.database,
      scope,
      async (transaction) =>
        (await transaction.selectFrom("financeAccount").selectAll().where("cashbookId", "=", cashbookId)
          .orderBy("createdAt").orderBy("id").execute()).map(accountOf),
    );
  }

  createAccount(scope: FinanceScope, account: NewFinanceAccount): Promise<FinanceAccount>
  {
    return inScope(this.database, scope, async (transaction) =>
      accountOf(
        await transaction.insertInto("financeAccount").values({
          cashbookId: account.cashbookId,
          name: account.name,
          kind: account.kind,
          parentAccountId: account.parentAccountId,
          cardClosingDay: account.cardClosingDay,
          cardDueDay: account.cardDueDay,
        }).returningAll().executeTakeFirstOrThrow(),
      ));
  }

  async updateAccount(scope: FinanceScope, account: FinanceAccount): Promise<void>
  {
    await inScope(this.database, scope, (transaction) =>
      transaction.updateTable("financeAccount").set({
        name: account.name,
        cardClosingDay: account.cardClosingDay,
        cardDueDay: account.cardDueDay,
        archivedAt: account.archived ? sql<Date>`COALESCE(archived_at, now())` : null,
      }).where("id", "=", account.id).execute());
  }

  insertTransactions(
    scope: FinanceScope,
    transactions: readonly NewFinanceTransaction[],
  ): Promise<readonly FinanceTransaction[]>
  {
    return inScope(this.database, scope, (transaction) => insertAll(transaction, transactions));
  }

  savePlatformTransaction(
    scope: FinanceScope,
    transaction: NewFinanceTransaction,
  ): Promise<PlatformTransactionSaved>
  {
    return inScope(this.database, scope, async (database) =>
    {
      // The unique index on the platform's id keeps the transaction once, however many times it is sent at once.
      const inserted = await database.insertInto("financeTransaction").values(
        newTransactionValues(transaction),
      )
        .onConflict((conflict) =>
          conflict.columns(["platformId", "tenantId", "agentId", "externalId"]).where(
            "externalId",
            "is not",
            null,
          )
            .doNothing()
        ).returning(transactionColumns).executeTakeFirst();
      if (inserted !== undefined) return { transaction: transactionOf(inserted), created: true };
      const existing = await database.selectFrom("financeTransaction").select(transactionColumns)
        .where("externalId", "=", transaction.externalId).executeTakeFirstOrThrow();
      return { transaction: transactionOf(existing), created: false };
    });
  }

  saveRefund(
    scope: FinanceScope,
    originalExternalId: string,
    refundExternalId: string,
    decide: (original: FinanceTransaction | null, refunds: readonly FinanceTransaction[]) => RefundDecision,
  ): Promise<RefundSaved>
  {
    return inScope(this.database, scope, async (database) =>
    {
      // The original is locked until this transaction ends: a refund sent at the same time waits, then sees this one.
      const original = await lockedByExternalId(database, originalExternalId);
      const again = await database.selectFrom("financeTransaction").select(transactionColumns)
        .where("externalId", "=", refundExternalId).executeTakeFirst();
      if (again !== undefined) return { kind: "SAVED", transaction: transactionOf(again), created: false };
      const decision = decide(original, original === null ? [] : await refundsOf(database, original.id));
      if (decision.kind === "REFUSED") return decision;
      const [inserted] = await insertAll(database, [decision.transaction]);
      if (inserted === undefined) throw new Error("The refund was not kept");
      return { kind: "SAVED", transaction: inserted, created: true };
    });
  }

  changeSent(
    scope: FinanceScope,
    externalId: string,
    decide: (found: FinanceTransaction | null, refunds: readonly FinanceTransaction[]) => ChangeDecision,
  ): Promise<ChangeSaved>
  {
    return inScope(this.database, scope, async (database) =>
    {
      const found = await lockedByExternalId(database, externalId);
      const decision = decide(found, found === null ? [] : await refundsOf(database, found.id));
      if (decision.kind === "REFUSED") return decision;
      await database.updateTable("financeTransaction").set(newTransactionValues(decision.transaction))
        .where("id", "=", decision.transaction.id).execute();
      return { kind: "SAVED", transaction: decision.transaction };
    });
  }

  getTransaction(scope: FinanceScope, transactionId: string): Promise<FinanceTransaction | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("financeTransaction").select(transactionColumns)
        .where("id", "=", transactionId).executeTakeFirst();
      return row === undefined ? null : transactionOf(row);
    });
  }

  findByExternalId(scope: FinanceScope, externalId: string): Promise<FinanceTransaction | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("financeTransaction").select(transactionColumns)
        .where("externalId", "=", externalId).executeTakeFirst();
      return row === undefined ? null : transactionOf(row);
    });
  }

  async updateTransaction(scope: FinanceScope, changed: FinanceTransaction): Promise<void>
  {
    await inScope(
      this.database,
      scope,
      (transaction) =>
        transaction.updateTable("financeTransaction").set(newTransactionValues(changed))
          .where("id", "=", changed.id).execute(),
    );
  }

  applyCardBill(
    scope: FinanceScope,
    inserts: readonly NewFinanceTransaction[],
    recordIds: readonly string[],
    billDueDate: string,
  ): Promise<readonly FinanceTransaction[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const recorded = recordIds.length === 0 ? [] : (await transaction.updateTable("financeTransaction")
        .set({ status: "RECORDED", billDueDate }).where("id", "in", [...recordIds]).where(
          "status",
          "=",
          "SCHEDULED",
        )
        .returning(transactionColumns).execute()).map(transactionOf);
      return [...recorded, ...await insertAll(transaction, inserts)];
    });
  }

  async deleteTransaction(scope: FinanceScope, transactionId: string): Promise<void>
  {
    await inScope(
      this.database,
      scope,
      (transaction) => transaction.deleteFrom("financeTransaction").where("id", "=", transactionId).execute(),
    );
  }

  findTransactions(
    scope: FinanceScope,
    cashbookId: string,
    filter: TransactionFilter,
  ): Promise<readonly FinanceTransaction[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      let query = transaction.selectFrom("financeTransaction").select(transactionColumns)
        .where("cashbookId", "=", cashbookId);
      if (filter.from !== undefined)
      {
        query = query.where(sql<boolean>`transaction_date >= ${filter.from}::date`);
      }
      if (filter.to !== undefined) query = query.where(sql<boolean>`transaction_date <= ${filter.to}::date`);
      if (filter.statuses !== undefined) query = query.where("status", "in", [...filter.statuses]);
      if (filter.accountId !== undefined)
      {
        const accountId = filter.accountId;
        query = query.where((expression) =>
          expression.or([
            expression("fromAccountId", "=", accountId),
            expression("toAccountId", "=", accountId),
          ])
        );
      }
      if (filter.billDueFrom !== undefined)
      {
        query = query.where(sql<boolean>`bill_due_date >= ${filter.billDueFrom}::date`);
      }
      if (filter.billDueTo !== undefined)
      {
        query = query.where(sql<boolean>`bill_due_date <= ${filter.billDueTo}::date`);
      }
      if (filter.text !== undefined)
      {
        query = query.where(sql<boolean>`position(lower(${filter.text}) in lower(description)) > 0`);
      }
      return (await query.orderBy("transactionDate", "desc").orderBy("id", "desc").limit(filter.limit)
        .execute())
        .map(transactionOf);
    });
  }

  flows(scope: FinanceScope, cashbookId: string, period: Period): Promise<readonly AccountFlow[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const from = period.from ?? null;
      const to = period.to ?? null;
      const result = await sql<FlowRow>`
        SELECT account_id AS "accountId", sum(in_cents)::text AS "inCents", sum(out_cents)::text AS "outCents"
        FROM (
          SELECT to_account_id AS account_id, amount_cents AS in_cents, 0 AS out_cents
          FROM finance_transaction
          WHERE cashbook_id = ${cashbookId} AND status = 'RECORDED'
            AND (${from}::date IS NULL OR transaction_date >= ${from}::date)
            AND (${to}::date IS NULL OR transaction_date <= ${to}::date)
          UNION ALL
          SELECT from_account_id, 0, amount_cents
          FROM finance_transaction
          WHERE cashbook_id = ${cashbookId} AND status = 'RECORDED'
            AND (${from}::date IS NULL OR transaction_date >= ${from}::date)
            AND (${to}::date IS NULL OR transaction_date <= ${to}::date)
        ) AS movement
        GROUP BY account_id`.execute(transaction);
      return result.rows.map((row) => ({
        accountId: row.accountId,
        inCents: Number(row.inCents),
        outCents: Number(row.outCents),
      }));
    });
  }

  firstRecordedDate(scope: FinanceScope, cashbookId: string): Promise<string | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("financeTransaction")
        .select(sql<string | null>`min(transaction_date)::text`.as("first")).where(
          "cashbookId",
          "=",
          cashbookId,
        )
        .where("status", "=", "RECORDED").executeTakeFirstOrThrow();
      return row.first;
    });
  }

  markSummaryOffered(scope: FinanceScope, cashbookId: string, at: Date): Promise<boolean>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const updated = await transaction.updateTable("cashbook").set({ summaryOfferedAt: at })
        .where("id", "=", cashbookId).where("summaryOfferedAt", "is", null).returning("id")
        .executeTakeFirst();
      return updated !== undefined;
    });
  }

  addReceipt(scope: FinanceScope, receipt: NewReceipt): Promise<Receipt>
  {
    return inScope(this.database, scope, async (transaction) =>
      receiptOf(
        await transaction.insertInto("financeReceipt").values({
          transactionId: receipt.transactionId,
          fileName: receipt.fileName,
          contentType: receipt.contentType,
          sizeBytes: String(receipt.sizeBytes),
          storageKey: receipt.storageKey,
          readAmountCents: receipt.readAmountCents === null ? null : String(receipt.readAmountCents),
          readDate: receipt.readDate,
          readMerchant: receipt.readMerchant,
        }).returning(receiptColumns).executeTakeFirstOrThrow(),
      ));
  }

  listReceipts(scope: FinanceScope, transactionIds: readonly string[]): Promise<readonly Receipt[]>
  {
    if (transactionIds.length === 0) return Promise.resolve([]);
    return inScope(
      this.database,
      scope,
      async (transaction) =>
        (await transaction.selectFrom("financeReceipt").select(receiptColumns)
          .where("transactionId", "in", [...transactionIds]).orderBy("createdAt").orderBy("id").execute())
          .map(receiptOf),
    );
  }

  getReceipt(scope: FinanceScope, receiptId: string): Promise<Receipt | null>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const row = await transaction.selectFrom("financeReceipt").select(receiptColumns).where(
        "id",
        "=",
        receiptId,
      )
        .executeTakeFirst();
      return row === undefined ? null : receiptOf(row);
    });
  }

  receiptKeysOfPerson(scope: FinanceScope, personId: string): Promise<readonly string[]>
  {
    return this.keys(scope, sql`SELECT finance_person_receipt_keys(${personId}) AS keys`);
  }

  receiptKeysOfGroup(scope: FinanceScope, groupId: string): Promise<readonly string[]>
  {
    return this.keys(scope, sql`SELECT finance_group_receipt_keys(${groupId}) AS keys`);
  }

  async erasePerson(scope: FinanceScope, personId: string): Promise<void>
  {
    await inScope(
      this.database,
      scope,
      (transaction) => sql`SELECT finance_erase_person(${personId})`.execute(transaction),
    );
  }

  async eraseGroup(scope: FinanceScope, groupId: string): Promise<void>
  {
    await inScope(
      this.database,
      scope,
      (transaction) => sql`SELECT finance_erase_group(${groupId})`.execute(transaction),
    );
  }

  receiptKeysOfAgent(scope: FinanceScope): Promise<readonly string[]>
  {
    return this.keys(scope, sql`SELECT finance_agent_receipt_keys() AS keys`);
  }

  async eraseAgent(scope: FinanceScope): Promise<void>
  {
    await inScope(
      this.database,
      scope,
      (transaction) => sql`SELECT finance_erase_agent()`.execute(transaction),
    );
  }

  receiptKeysOfTenant(scope: FinanceTenantScope): Promise<readonly string[]>
  {
    return this.keys(scope, sql`SELECT finance_tenant_receipt_keys() AS keys`);
  }

  async eraseTenant(scope: FinanceTenantScope): Promise<void>
  {
    await inScope(
      this.database,
      scope,
      (transaction) => sql`SELECT finance_erase_tenant()`.execute(transaction),
    );
  }

  private keys(scope: FinanceTenantScope, query: RawBuilder<ErasedRow>): Promise<readonly string[]>
  {
    return inScope(this.database, scope, async (transaction) =>
    {
      const { rows } = await query.execute(transaction);
      return rows[0]?.keys ?? [];
    });
  }
}

interface ErasedRow
{
  readonly keys: string[] | null;
}

const receiptColumns = [
  "id",
  "transactionId",
  "fileName",
  "contentType",
  sql<string>`size_bytes::text`.as("sizeBytes"),
  "storageKey",
  sql<string | null>`read_amount_cents::text`.as("readAmountCents"),
  sql<string | null>`read_date::text`.as("readDate"),
  "readMerchant",
] as const;

/** The transaction the platform sent under an id, locked for this transaction's life, or null. */
async function lockedByExternalId(
  database: Kysely<DB>,
  externalId: string,
): Promise<FinanceTransaction | null>
{
  const row = await database.selectFrom("financeTransaction").select(transactionColumns)
    .where("externalId", "=", externalId).forUpdate().executeTakeFirst();
  return row === undefined ? null : transactionOf(row);
}

async function refundsOf(database: Kysely<DB>, originalId: string): Promise<readonly FinanceTransaction[]>
{
  return (await database.selectFrom("financeTransaction").select(transactionColumns)
    .where("refundOfId", "=", originalId).execute()).map(transactionOf);
}

async function insertAll(
  database: Kysely<DB>,
  transactions: readonly NewFinanceTransaction[],
): Promise<readonly FinanceTransaction[]>
{
  if (transactions.length === 0) return [];
  const rows = await database.insertInto("financeTransaction").values(transactions.map(newTransactionValues))
    .returning(transactionColumns).execute();
  return rows.map(transactionOf);
}
