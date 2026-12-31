import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { NewFinanceTransaction } from "../../../src/domain/entities/finance/finance-transaction.ts";
import type {
  CashbookOwners,
  FinanceScope,
  Period,
} from "../../../src/domain/repositories/finance/i-finance-repository.ts";
import { PostgreSqlFinances } from "../../../src/infrastructure/postgresql/finance/postgresql-finances.ts";
import type { DB } from "../../../src/infrastructure/postgresql/generated/database.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

interface RoleRow
{
  readonly rolbypassrls: boolean;
  readonly rolsuper: boolean;
}

let environment: DatabaseEnvironment;
let owner: pg.Pool;
let runtime: pg.Pool;
let finances: PostgreSqlFinances;

const scope: FinanceScope = { platformId: randomUUID(), tenantId: randomUUID(), agentId: randomUUID() };
const otherAgent: FinanceScope = { ...scope, agentId: randomUUID() };
const otherPlatform: FinanceScope = { ...scope, platformId: randomUUID() };
// Another customer of the same platform whose agent has the very same id: an agent's id is unique only within its customer.
const otherCustomer: FinanceScope = { ...scope, tenantId: randomUUID() };
const personId = randomUUID();
const groupId = randomUUID();
const everyone: CashbookOwners = { personIds: [personId], groupIds: [groupId], agent: true };

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
  owner = new pg.Pool({ connectionString: environment.connectionUrl("finances_owner") });
  runtime = new pg.Pool({ connectionString: environment.connectionUrl("finances") });
  finances = new PostgreSqlFinances(
    new Kysely<DB>({ dialect: new PostgresDialect({ pool: runtime }), plugins: [new CamelCasePlugin()] }),
  );
}, 300000);

afterAll(async () =>
{
  await runtime.end();
  await owner.end();
  await environment.stop();
}, 300000);

interface CashbookOwner
{
  readonly ownerKind: "PERSON" | "GROUP";
  readonly ownerId: string;
}

async function world(
  name: string,
  owner: CashbookOwner = {
    ownerKind: "PERSON",
    ownerId: personId,
  },
  at: FinanceScope = scope,
)
{
  const cashbook = await finances.createCashbook(at, {
    ...owner,
    name,
    currency: "BRL",
  });
  const bank = await finances.createAccount(at, {
    cashbookId: cashbook.id,
    name: "Banco",
    kind: "MONEY",
    parentAccountId: null,
    cardClosingDay: null,
    cardDueDay: null,
  });
  const income = await finances.createAccount(at, {
    cashbookId: cashbook.id,
    name: "Salário",
    kind: "INCOME",
    parentAccountId: null,
    cardClosingDay: null,
    cardDueDay: null,
  });
  const card = await finances.createAccount(at, {
    cashbookId: cashbook.id,
    name: "Cartão",
    kind: "DEBT",
    parentAccountId: null,
    cardClosingDay: 10,
    cardDueDay: 20,
  });
  return { cashbook, bank, income, card };
}

function transaction(
  cashbookId: string,
  overrides: Partial<NewFinanceTransaction> = {},
): NewFinanceTransaction
{
  return {
    cashbookId,
    date: "2026-11-05",
    amountCents: 10000,
    fromAccountId: null,
    toAccountId: null,
    description: "",
    tags: [],
    status: "DRAFT",
    origin: "PERSON",
    externalId: null,
    refundOfId: null,
    billDueDate: null,
    reminderId: null,
    createdById: null,
    ...overrides,
  };
}

it("shows a cashbook to its owner's call and to nobody else's, and nothing to another agent or application", async () =>
{
  const mine = await finances.createCashbook(scope, {
    ownerKind: "PERSON",
    ownerId: personId,
    name: "Casa 1",
    currency: "BRL",
  });
  const shared = await finances.createCashbook(scope, {
    ownerKind: "GROUP",
    ownerId: groupId,
    name: "Casa 1",
    currency: "BRL",
  });
  const company = await finances.createCashbook(scope, {
    ownerKind: "TENANT",
    ownerId: null,
    name: "Casa 1",
    currency: "BRL",
  });
  const ids = async (owners: CashbookOwners, where = scope) =>
    (await finances.listCashbooks(where, owners)).map(({ id }) => id);
  expect(await ids(everyone)).toEqual(expect.arrayContaining([mine.id, shared.id, company.id]));
  expect(await ids({ personIds: [], groupIds: [groupId], agent: false })).toEqual([shared.id]);
  expect(await ids({ personIds: [personId], groupIds: [], agent: false })).toEqual([mine.id]);
  expect(await ids({ personIds: [], groupIds: [], agent: true })).toEqual([company.id]);
  expect(await ids({ personIds: [], groupIds: [], agent: false })).toEqual([]);
  expect(await ids(everyone, otherAgent)).toEqual([]);
  expect(await ids(everyone, otherPlatform)).toEqual([]);
  expect(await finances.getCashbook(otherAgent, mine.id)).toBeNull();
  // The same name once for each owner, whatever its letters.
  await expect(
    finances.createCashbook(scope, {
      ownerKind: "PERSON",
      ownerId: personId,
      name: "CASA 1",
      currency: "BRL",
    }),
  )
    .rejects.toThrow();
  expect((await finances.findCashbook(scope, "TENANT", null, "casa 1"))?.id).toBe(company.id);
});

it("sees no row without the agent it acts for, even with the runtime login's own query", async () =>
{
  const { cashbook } = await world("Isolado");
  const bare = await runtime.query("SELECT count(*)::int AS rows FROM cashbook");
  expect(bare.rows[0]).toEqual({ rows: 0 });
  const scoped = await runtime.connect();
  try
  {
    await scoped.query(
      "SELECT set_config('app.platform_id', $1, false), set_config('app.tenant_id', $2, false), set_config('app.agent_id', $3, false)",
      [
        otherAgent.platformId,
        otherAgent.tenantId,
        otherAgent.agentId,
      ],
    );
    expect((await scoped.query("SELECT id FROM cashbook WHERE id = $1", [cashbook.id])).rows).toEqual(
      [],
    );
    await expect(scoped.query(
      "INSERT INTO cashbook (platform_id, tenant_id, agent_id, owner_kind, owner_id, name, currency) VALUES ($1, $2, $3, 'PERSON', 'x', 'Roubo', 'BRL')",
      [scope.platformId, scope.tenantId, scope.agentId],
    )).rejects.toThrow();
  }
  finally
  {
    scoped.release();
  }
});

it("keeps a draft out of every balance and counts a recorded one, in a period", async () =>
{
  const { cashbook, bank, income } = await world("Saldos");
  await finances.insertTransactions(scope, [
    transaction(cashbook.id, { status: "DRAFT", amountCents: 999 }),
    transaction(cashbook.id, {
      status: "SCHEDULED",
      fromAccountId: income.id,
      toAccountId: bank.id,
      amountCents: 777,
    }),
    transaction(cashbook.id, {
      status: "CANCELLED",
      fromAccountId: income.id,
      toAccountId: bank.id,
      amountCents: 555,
    }),
    transaction(cashbook.id, {
      status: "RECORDED",
      fromAccountId: income.id,
      toAccountId: bank.id,
      amountCents: 10000,
      date: "2026-11-05",
    }),
    transaction(cashbook.id, {
      status: "RECORDED",
      fromAccountId: income.id,
      toAccountId: bank.id,
      amountCents: 2500,
      date: "2026-12-05",
    }),
  ]);
  const inOf = async (period: Period) =>
    (await finances.flows(scope, cashbook.id, period)).find(({ accountId }) => accountId === bank.id)
      ?.inCents;
  expect(await inOf({})).toBe(12500);
  expect(await inOf({ from: "2026-11-01", to: "2026-11-30" })).toBe(10000);
  expect(await inOf({ from: "2026-12-01" })).toBe(2500);
  expect(await finances.firstRecordedDate(scope, cashbook.id)).toBe("2026-11-05");
  expect((await finances.findTransactions(scope, cashbook.id, { limit: 10 })).map(({ date }) => date)[0])
    .toMatch(/^\d{4}-\d{2}-\d{2}$/u);
});

it("refuses a transaction that is not a draft without its accounts, or the same account twice, or an amount of zero", async () =>
{
  const { cashbook, bank } = await world("Regras");
  await expect(finances.insertTransactions(scope, [transaction(cashbook.id, { status: "RECORDED" })])).rejects
    .toThrow();
  await expect(finances.insertTransactions(scope, [
    transaction(cashbook.id, { status: "RECORDED", fromAccountId: bank.id, toAccountId: bank.id }),
  ])).rejects.toThrow();
  await expect(finances.insertTransactions(scope, [transaction(cashbook.id, { amountCents: 0 })])).rejects
    .toThrow();
  // An account of another cashbook is no account of this one.
  const other = await world("Regras 2");
  await expect(finances.insertTransactions(scope, [
    transaction(cashbook.id, { status: "RECORDED", fromAccountId: other.bank.id, toAccountId: bank.id }),
  ])).rejects.toThrow();
});

it("keeps a transaction the platform sends once, even sent at the same time", async () =>
{
  const { cashbook, bank, income } = await world("Idempotente");
  const sent = transaction(cashbook.id, {
    status: "RECORDED",
    origin: "APPLICATION",
    externalId: "pay-1",
    fromAccountId: income.id,
    toAccountId: bank.id,
  });
  const results = await Promise.all(
    Array.from({ length: 8 }, () => finances.savePlatformTransaction(scope, sent)),
  );
  expect(results.filter(({ created }) => created)).toHaveLength(1);
  expect(new Set(results.map(({ transaction: kept }) => kept.id)).size).toBe(1);
  expect(await finances.findTransactions(scope, cashbook.id, { limit: 10 })).toHaveLength(1);
  // The same id in another platform or agent is another transaction.
  const elsewhere = await finances.getTransaction(otherAgent, results[0]?.transaction.id ?? "");
  expect(elsewhere).toBeNull();
  expect(await finances.findByExternalId(otherPlatform, "pay-1")).toBeNull();
  // Only the platform's transactions carry its id.
  await expect(finances.insertTransactions(scope, [transaction(cashbook.id, { externalId: "x" })])).rejects
    .toThrow();
});

it("confirms a card bill all or nothing", async () =>
{
  const { cashbook, card, bank, income } = await world("Fatura");
  const [scheduled] = await finances.insertTransactions(scope, [
    transaction(cashbook.id, {
      status: "SCHEDULED",
      fromAccountId: card.id,
      toAccountId: income.id,
      billDueDate: "2026-12-20",
    }),
  ]);
  if (scheduled === undefined) throw new Error("not kept");
  await expect(finances.applyCardBill(
    scope,
    [transaction(cashbook.id, { status: "RECORDED", fromAccountId: bank.id, toAccountId: bank.id })],
    [scheduled.id],
    "2026-12-20",
  )).rejects.toThrow();
  expect((await finances.getTransaction(scope, scheduled.id))?.status).toBe("SCHEDULED");
  const recorded = await finances.applyCardBill(
    scope,
    [transaction(cashbook.id, {
      status: "RECORDED",
      fromAccountId: card.id,
      toAccountId: income.id,
      amountCents: 4590,
    })],
    [scheduled.id],
    "2027-01-20",
  );
  expect(recorded).toHaveLength(2);
  expect((await finances.getTransaction(scope, scheduled.id))?.status).toBe("RECORDED");
  // The installment moved to the bill of the PDF (172bf07), so it is found on that bill's date and no longer on its old one.
  const onBill = async (date: string) =>
    (await finances.findTransactions(scope, cashbook.id, { billDueFrom: date, billDueTo: date, limit: 10 }))
      .length;
  expect(await onBill("2027-01-20")).toBe(1);
  expect(await onBill("2026-12-20")).toBe(0);
});

it("keeps a receipt as long as its transaction lives, and offers the summary once", async () =>
{
  const { cashbook, bank, income } = await world("Recibos");
  const [spent] = await finances.insertTransactions(scope, [
    transaction(cashbook.id, { status: "RECORDED", fromAccountId: bank.id, toAccountId: income.id }),
  ]);
  if (spent === undefined) throw new Error("not kept");
  const receipt = await finances.addReceipt(scope, {
    transactionId: spent.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    sizeBytes: 3,
    storageKey: "app/t/receipts/1",
    readAmountCents: 8735,
    readDate: "2026-11-05",
    readMerchant: "Mercado",
  });
  expect(receipt).toMatchObject({ readAmountCents: 8735, readDate: "2026-11-05", readMerchant: "Mercado" });
  expect(await finances.getReceipt(scope, receipt.id)).toMatchObject({
    sizeBytes: 3,
    storageKey: "app/t/receipts/1",
  });
  expect(await finances.getReceipt(otherAgent, receipt.id)).toBeNull();
  expect(await finances.listReceipts(scope, [spent.id])).toHaveLength(1);
  expect(await finances.markSummaryOffered(scope, cashbook.id, new Date())).toBe(true);
  expect(await finances.markSummaryOffered(scope, cashbook.id, new Date())).toBe(false);
  await finances.deleteTransaction(scope, spent.id);
  expect(await finances.getReceipt(scope, receipt.id)).toBeNull();
});

it("erases a person's own cashbooks with their receipts, and leaves the others' transactions without their author", async () =>
{
  const own = await world("Apagar pessoa", { ownerKind: "PERSON", ownerId: "gone" });
  const shared = await world("Apagar grupo", { ownerKind: "GROUP", ownerId: "family" });
  const [mine] = await finances.insertTransactions(scope, [
    transaction(own.cashbook.id, {
      status: "RECORDED",
      fromAccountId: own.bank.id,
      toAccountId: own.income.id,
    }),
  ]);
  const [told] = await finances.insertTransactions(scope, [
    transaction(shared.cashbook.id, {
      status: "RECORDED",
      fromAccountId: shared.bank.id,
      toAccountId: shared.income.id,
      createdById: "gone",
    }),
  ]);
  if (mine === undefined || told === undefined) throw new Error("not kept");
  await finances.addReceipt(scope, {
    transactionId: mine.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    sizeBytes: 3,
    storageKey: "app/t/gone/1",
    readAmountCents: null,
    readDate: null,
    readMerchant: null,
  });
  expect(await finances.receiptKeysOfPerson(otherAgent, "gone")).toEqual([]);
  expect(await finances.receiptKeysOfPerson(scope, "gone")).toEqual(["app/t/gone/1"]);
  await finances.erasePerson(scope, "gone");
  expect(await finances.getCashbook(scope, own.cashbook.id)).toBeNull();
  expect(await finances.getTransaction(scope, mine.id)).toBeNull();
  expect((await finances.getTransaction(scope, told.id))?.createdById).toBeNull();
  expect(await finances.receiptKeysOfGroup(scope, "family")).toEqual([]);
  await finances.eraseGroup(scope, "family");
  expect(await finances.getCashbook(scope, shared.cashbook.id)).toBeNull();
});

it("keeps two customers of one platform apart even when their agents have the same id, and erases one without the other", async () =>
{
  const mine = await world("Cliente um", { ownerKind: "PERSON", ownerId: "same-person" });
  const theirs = await finances.createCashbook(otherCustomer, {
    ownerKind: "PERSON",
    ownerId: "same-person",
    name: "Cliente um",
    currency: "BRL",
  });
  // The same platform, the same agent id, the same owner and the same name: one cashbook for each customer.
  expect(theirs.id).not.toBe(mine.cashbook.id);
  expect(await finances.getCashbook(scope, theirs.id)).toBeNull();
  expect(await finances.getCashbook(otherCustomer, mine.cashbook.id)).toBeNull();
  expect((await finances.getCashbook(otherCustomer, theirs.id))?.id).toBe(theirs.id);
  await finances.erasePerson(otherCustomer, "same-person");
  expect(await finances.getCashbook(otherCustomer, theirs.id)).toBeNull();
  expect((await finances.getCashbook(scope, mine.cashbook.id))?.id).toBe(mine.cashbook.id);
});

it("erases an agent with everything it kept, leaves its neighbours alone, and changes nothing the second time", async () =>
{
  const own = await world("Apagar agente", { ownerKind: "PERSON", ownerId: "someone" });
  const [mine] = await finances.insertTransactions(scope, [
    transaction(own.cashbook.id, {
      status: "RECORDED",
      fromAccountId: own.bank.id,
      toAccountId: own.income.id,
    }),
  ]);
  if (mine === undefined) throw new Error("not kept");
  await finances.addReceipt(scope, {
    transactionId: mine.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    sizeBytes: 3,
    storageKey: "app/t/agent/1",
    readAmountCents: null,
    readDate: null,
    readMerchant: null,
  });
  // Another agent of the same customer, and the same agent id under another customer: both must keep their rows.
  const neighbour = await finances.createCashbook(otherAgent, {
    ownerKind: "PERSON",
    ownerId: "someone",
    name: "Apagar agente",
    currency: "BRL",
  });
  const otherCustomersAgent = await finances.createCashbook(otherCustomer, {
    ownerKind: "PERSON",
    ownerId: "someone",
    name: "Apagar agente",
    currency: "BRL",
  });
  expect(await finances.receiptKeysOfAgent(otherAgent)).toEqual([]);
  expect(await finances.receiptKeysOfAgent(otherCustomer)).toEqual([]);
  expect(await finances.receiptKeysOfAgent(scope)).toEqual(["app/t/agent/1"]);
  await finances.eraseAgent(scope);
  expect(await finances.getCashbook(scope, own.cashbook.id)).toBeNull();
  expect(await finances.getTransaction(scope, mine.id)).toBeNull();
  expect(await finances.receiptKeysOfAgent(scope)).toEqual([]);
  expect((await finances.getCashbook(otherAgent, neighbour.id))?.id).toBe(neighbour.id);
  expect((await finances.getCashbook(otherCustomer, otherCustomersAgent.id))?.id).toBe(
    otherCustomersAgent.id,
  );
  await finances.eraseAgent(scope);
  expect((await finances.getCashbook(otherAgent, neighbour.id))?.id).toBe(neighbour.id);
  expect((await finances.getCashbook(otherCustomer, otherCustomersAgent.id))?.id).toBe(
    otherCustomersAgent.id,
  );
});

it("erases a customer: every agent's cashbooks go with their receipts, another customer keeps its own, and a second run changes nothing", async () =>
{
  // A customer of its own, so that the others in this file keep what they made.
  const customer: FinanceScope = { ...scope, tenantId: randomUUID() };
  const customersOther: FinanceScope = { ...customer, agentId: randomUUID() };
  const neighbour: FinanceScope = { ...scope, tenantId: randomUUID() };
  const first = await world("Apagar cliente um", { ownerKind: "PERSON", ownerId: "tenant-gone" }, customer);
  const [spent] = await finances.insertTransactions(customer, [
    transaction(first.cashbook.id, {
      status: "RECORDED",
      fromAccountId: first.bank.id,
      toAccountId: first.income.id,
    }),
  ]);
  if (spent === undefined) throw new Error("not kept");
  await finances.addReceipt(customer, {
    transactionId: spent.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    sizeBytes: 3,
    storageKey: "app/t/tenant/1",
    readAmountCents: null,
    readDate: null,
    readMerchant: null,
  });
  const second = await finances.createCashbook(customersOther, {
    ownerKind: "PERSON",
    ownerId: "tenant-gone",
    name: "Apagar cliente dois",
    currency: "BRL",
  });
  const theirs = await finances.createCashbook(neighbour, {
    ownerKind: "PERSON",
    ownerId: "tenant-gone",
    name: "Cliente vizinho",
    currency: "BRL",
  });
  // The keys come from every agent of the customer and from no other customer.
  const wholeCustomer = { platformId: customer.platformId, tenantId: customer.tenantId };
  expect(await finances.receiptKeysOfTenant(wholeCustomer)).toEqual(["app/t/tenant/1"]);
  expect(await finances.receiptKeysOfTenant(neighbour)).toEqual([]);
  // Asked for the whole customer, with no agent, it reaches every agent's rows: that is what the last agent's step needs.
  await finances.eraseTenant(wholeCustomer);
  expect(await finances.getCashbook(customer, first.cashbook.id)).toBeNull();
  expect(await finances.getTransaction(customer, spent.id)).toBeNull();
  expect(await finances.getCashbook(customersOther, second.id)).toBeNull();
  expect((await finances.getCashbook(neighbour, theirs.id))?.id).toBe(theirs.id);
  expect(await finances.receiptKeysOfTenant(customer)).toEqual([]);
  // Asked as one agent, it reaches the same: the agent is not what the function looks at.
  await finances.eraseTenant(customersOther);
  expect((await finances.getCashbook(neighbour, theirs.id))?.id).toBe(theirs.id);
  // A customer that holds nothing is reached and nothing of another customer changes.
  await finances.eraseTenant({ ...neighbour, tenantId: "no-such-customer" });
  expect((await finances.getCashbook(neighbour, theirs.id))?.id).toBe(theirs.id);
});

it("gives the runtime login no more than the tables and no way to lift the isolation", async () =>
{
  const roles = await owner.query<RoleRow>(
    "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'finances_runtime'",
  );
  expect(roles.rows).toEqual([{ rolbypassrls: false, rolsuper: false }]);
  await expect(runtime.query("DROP TABLE cashbook")).rejects.toThrow();
  await expect(runtime.query("SET ROLE finances_owner")).rejects.toThrow();
});

it("decides refunds sent at the same time one after the other, so together they never exceed the payment", async () =>
{
  const { cashbook, bank, income } = await world("Estornos");
  await finances.savePlatformTransaction(
    scope,
    transaction(cashbook.id, {
      status: "RECORDED",
      origin: "APPLICATION",
      externalId: "pay-r",
      fromAccountId: income.id,
      toAccountId: bank.id,
      amountCents: 10000,
    }),
  );
  const refund = (id: string, amountCents: number) =>
    finances.saveRefund(scope, "pay-r", id, (original, refunds) =>
    {
      const given = refunds.reduce((total, { amountCents: cents }) => total + cents, 0);
      if (original === null || amountCents > original.amountCents - given)
      {
        return { kind: "REFUSED", refused: "more" };
      }
      return {
        kind: "INSERT",
        transaction: transaction(cashbook.id, {
          status: "RECORDED",
          origin: "APPLICATION",
          externalId: id,
          refundOfId: original.id,
          fromAccountId: bank.id,
          toAccountId: income.id,
          amountCents,
        }),
      };
    });
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) => refund(`refund-${String(index)}`, 3000)),
  );
  expect(results.filter(({ kind }) => kind === "SAVED")).toHaveLength(3);
  expect(results.filter(({ kind }) => kind === "REFUSED")).toHaveLength(3);
  const kept = await finances.findTransactions(scope, cashbook.id, { limit: 20 });
  expect(
    kept.filter(({ refundOfId }) => refundOfId !== null).reduce(
      (total, { amountCents }) => total + amountCents,
      0,
    ),
  )
    .toBe(9000);
  // The same refund sent again is the one kept.
  const again = await refund("refund-0", 3000);
  expect(again.kind === "SAVED" && again.created).toBe(false);
});
