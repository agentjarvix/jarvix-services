import { zipSync } from "fflate";
import { expect, it } from "vitest";
import { cashbookAudience } from "../src/domain/services/finance/cashbook-audience.ts";
import { FinanceErasure } from "../src/domain/services/finance/finance-erasure.ts";
import { FinanceOperations } from "../src/domain/services/finance/finance-operations.ts";
import { XlsxWriter } from "../src/infrastructure/spreadsheet/xlsx-writer.ts";
import { InMemoryFinances } from "./support/in-memory-finances.ts";
import { InMemoryReceiptStorage } from "./support/in-memory-receipt-storage.ts";
import { readZip } from "./support/read-zip.ts";

/** Receipts, the export and the erasure, tested at the domain with the receipt files in memory. */
async function world()
{
  const store = new InMemoryFinances();
  const storage = new InMemoryReceiptStorage();
  const operations = new FinanceOperations(
    store,
    () => new Date("2026-12-24T12:00:00Z"),
    storage,
    new XlsxWriter(),
  );
  const caller = {
    platformId: "app",
    tenantId: "customer-1",
    agentId: "t",
    personId: "p1",
    agentCashbookAllowed: false,
  };
  const audience = cashbookAudience(caller);
  const stranger = cashbookAudience({ ...caller, personId: "p2" });
  if (audience === null || stranger === null) throw new Error("no audience");
  const cashbook = await operations.saveCashbook(audience, {
    ownerKind: "PERSON",
    name: "Casa",
    currency: "BRL",
  });
  if (!cashbook.ok) throw new Error(cashbook.refused);
  const accounts = async (name: string, kind: "MONEY" | "EXPENSE", parentAccountId?: string) =>
  {
    const saved = await operations.saveAccount(audience, {
      cashbookId: cashbook.value.id,
      name,
      kind,
      ...(parentAccountId === undefined ? {} : { parentAccountId }),
    });
    if (!saved.ok) throw new Error(saved.refused);
    return saved.value;
  };
  const bank = await accounts("Banco", "MONEY");
  const travel = await accounts("Viagem", "EXPENSE");
  const taxi = await accounts("Táxi", "EXPENSE", travel.id);
  const spend = async (date: string, amount: number, to: string, description: string) =>
  {
    const saved = await operations.saveTransaction(audience, {
      cashbookId: cashbook.value.id,
      date,
      amountCents: amount,
      fromAccountId: bank.id,
      toAccountId: to,
      description,
      tags: [],
      status: "RECORDED",
    });
    if (!saved.ok) throw new Error(saved.refused);
    return saved.value.transaction;
  };
  return { store, storage, operations, audience, stranger, cashbook: cashbook.value, taxi, travel, spend };
}

const limit = 25 * 1024 * 1024;

it("criterion 5, at the domain: keeps a receipt's file in the storage and its row with what was read, until the transaction goes", async () =>
{
  const { operations, audience, stranger, spend, taxi, storage } = await world();
  const spent = await spend("2026-12-20", 8735, taxi.id, "Mercado Central");
  const attached = await operations.attachReceipt(audience, {
    transactionId: spent.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array([1, 2, 3]),
    readAmountCents: 8735,
    readDate: "2026-12-20",
    readMerchant: "Mercado Central",
  });
  if (!attached.ok) throw new Error(attached.refused);
  expect(attached.value).toMatchObject({
    sizeBytes: 3,
    readAmountCents: 8735,
    readDate: "2026-12-20",
    readMerchant: "Mercado Central",
  });
  expect([...storage.objects.keys()]).toEqual([attached.value.storageKey]);
  const kept = await operations.openReceipt(audience, attached.value.id);
  expect(kept.ok && [...kept.value.bytes]).toEqual([1, 2, 3]);
  expect((await operations.openReceipt(stranger, attached.value.id)).ok).toBe(false);
  expect(
    (await operations.attachReceipt(stranger, {
      transactionId: spent.id,
      fileName: "x",
      contentType: "image/jpeg",
      content: new Uint8Array([1]),
    })).ok,
  ).toBe(false);
  expect(storage.objects.size).toBe(1);
  await operations.deleteTransaction(audience, spent.id);
  expect((await operations.openReceipt(audience, attached.value.id)).ok).toBe(false);
  expect(storage.objects.size).toBe(0);
});

it("criterion 8, at the domain: exports the period as a spreadsheet with real dates and numbers, a refund negative, and the receipts beside it", async () =>
{
  const { operations, audience, spend, taxi, travel, cashbook } = await world();
  const first = await spend("2026-11-10", 3250, taxi.id, "=cmd|' /C calc'!A0");
  await spend("2026-11-20", 1000, travel.id, "Almoço, com vírgula");
  await spend("2026-12-05", 9900, travel.id, "Fora do período");
  await operations.attachReceipt(audience, {
    transactionId: first.id,
    fileName: "taxi.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array([1, 2]),
  });
  const exported = await operations.export(
    audience,
    cashbook.id,
    { from: "2026-11-01", to: "2026-11-30" },
    "pt-BR",
    limit,
  );
  if (!exported.ok) throw new Error(exported.refused);
  expect(exported.value.spreadsheet.fileName).toBe("Casa.xlsx");
  expect(exported.value.spreadsheet.contentType).toContain("spreadsheetml");
  const files = readZip(exported.value.spreadsheet.bytes);
  const sheet = new TextDecoder().decode(files.get("xl/worksheets/sheet1.xml"));
  const strings = new TextDecoder().decode(files.get("xl/sharedStrings.xml") ?? new Uint8Array());
  const styles = new TextDecoder().decode(files.get("xl/styles.xml"));
  const everything = sheet + strings;
  // Titles in the person's language; the formula is text, not a formula; the period is respected.
  expect(everything).toContain("Descrição");
  expect(everything).toContain("Viagem › Táxi");
  expect(everything).toContain("=cmd|");
  expect(sheet).not.toContain("<f>");
  expect(everything).not.toContain("Fora do período");
  // Dates are serial numbers formatted dd/mm/yyyy, and amounts are numbers formatted #,##0.00.
  expect(styles).toContain("dd/mm/yyyy");
  // "#,##0.00" is the format Excel numbers 4 itself.
  expect(styles).toContain("numFmtId=\"4\"");
  const serial = String(Date.UTC(2026, 10, 10) / 86_400_000 + 25_569);
  expect(sheet).toContain(`<v>${serial}</v>`);
  expect(sheet).toContain("<v>32.5</v>");
  expect(everything).toContain(`receipts/`);
  expect(exported.value.receiptFiles.map(({ path }) => path)).toHaveLength(1);
  // The archive that goes to the person holds the spreadsheet and the receipt.
  const archive = readZip(zipSync(
    Object.fromEntries([
      [exported.value.spreadsheet.fileName, exported.value.spreadsheet.bytes],
      ...exported.value.receiptFiles.map(({ path, bytes }): [string, Uint8Array] => [path, bytes]),
    ]),
    { level: 0 },
  ));
  expect([...archive.keys()]).toContain("Casa.xlsx");
  expect([...(archive.get(exported.value.receiptFiles[0]?.path ?? "") ?? [])]).toEqual([1, 2]);
});

it("criterion 8: a refund is a negative number in the spreadsheet", async () =>
{
  const { store, operations, audience, spend, taxi, cashbook } = await world();
  const paid = await spend("2026-11-10", 5000, taxi.id, "Compra");
  await store.insertTransactions(audience.scope, [
    {
      ...paid,
      date: "2026-11-12",
      amountCents: 1500,
      origin: "APPLICATION",
      externalId: "refund-1",
      refundOfId: paid.id,
      description: "Estorno",
    },
  ]);
  const exported = await operations.export(
    audience,
    cashbook.id,
    { from: "2026-11-01", to: "2026-11-30" },
    "en",
    limit,
  );
  if (!exported.ok) throw new Error(exported.refused);
  const sheet = new TextDecoder().decode(
    readZip(exported.value.spreadsheet.bytes).get("xl/worksheets/sheet1.xml"),
  );
  expect(sheet).toContain("<v>50</v>");
  expect(sheet).toContain("<v>-15</v>");
});

it("asks for a shorter period when the files pass the limit, and reads no file", async () =>
{
  const { operations, audience, spend, taxi, cashbook, storage } = await world();
  const spent = await spend("2026-11-10", 3250, taxi.id, "Táxi");
  await operations.attachReceipt(audience, {
    transactionId: spent.id,
    fileName: "grande.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array(2000),
  });
  let reads = 0;
  const original = storage.get.bind(storage);
  storage.get = (key) =>
  {
    reads += 1;
    return original(key);
  };
  const refused = await operations.export(
    audience,
    cashbook.id,
    { from: "2026-11-01", to: "2026-11-30" },
    "en",
    1500,
  );
  expect(refused.ok ? "" : refused.refused).toContain("shorter period");
  expect(reads).toBe(0);
  expect(
    (await operations.export(
      audience,
      cashbook.id,
      { from: "2026-11-01", to: "2026-11-30" },
      "en",
      1_000_000,
    )).ok,
  )
    .toBe(true);
});

it("criterion 18, at the domain: erasing a person takes their cashbooks and receipts and leaves the others without the author", async () =>
{
  const { store, storage, operations, audience, spend, taxi } = await world();
  const spent = await spend("2026-11-10", 3250, taxi.id, "Táxi");
  const attached = await operations.attachReceipt(audience, {
    transactionId: spent.id,
    fileName: "taxi.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array([1]),
  });
  if (!attached.ok) throw new Error(attached.refused);
  const scope = audience.scope;
  const group = await store.createCashbook(scope, {
    ownerKind: "GROUP",
    ownerId: "family",
    name: "Família",
    currency: "BRL",
  });
  const [told] = await store.insertTransactions(scope, [{
    ...spent,
    cashbookId: group.id,
    createdById: "p1",
  }]);
  const erasure = new FinanceErasure(store, storage);
  expect(await erasure.erasePerson(scope, "p1")).toBe(1);
  expect(storage.objects.size).toBe(0);
  expect(await store.getTransaction(scope, spent.id)).toBeNull();
  expect((await store.getTransaction(scope, told?.id ?? ""))?.createdById).toBeNull();
  expect(await erasure.erasePerson(scope, "p1")).toBe(0);
  expect(await erasure.eraseGroup(scope, "family")).toBe(0);
  expect(await store.getCashbook(scope, group.id)).toBeNull();
});

it("erases the agent: every cashbook goes with its receipt files, and a second erasure changes nothing", async () =>
{
  const { store, storage, operations, audience, spend, taxi } = await world();
  const scope = audience.scope;
  const first = await spend("2026-11-10", 3250, taxi.id, "Táxi");
  const group = await store.createCashbook(scope, {
    ownerKind: "GROUP",
    ownerId: "family",
    name: "Família",
    currency: "BRL",
  });
  const [second] = await store.insertTransactions(scope, [{
    ...first,
    externalId: "tx-two",
    cashbookId: group.id,
  }]);
  const attached = await operations.attachReceipt(audience, {
    transactionId: first.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array([1]),
  });
  if (!attached.ok) throw new Error(attached.refused);
  await storage.put("second/receipt", new Uint8Array([2]), "image/jpeg");
  await store.addReceipt(scope, {
    transactionId: second?.id ?? "",
    fileName: "outra.jpg",
    contentType: "image/jpeg",
    sizeBytes: 1,
    storageKey: "second/receipt",
    readAmountCents: null,
    readDate: null,
    readMerchant: null,
  });
  expect(storage.objects.size).toBe(2);
  const erasure = new FinanceErasure(store, storage);
  expect(await erasure.eraseAgent(scope)).toBe(2);
  expect(storage.objects.size).toBe(0);
  expect(await store.getTransaction(scope, first.id)).toBeNull();
  expect(await store.getCashbook(scope, group.id)).toBeNull();
  expect(await erasure.eraseAgent(scope)).toBe(0);
});

it("erases the customer: the cashbooks of every agent go with their files, and another customer keeps its own", async () =>
{
  const { store, storage, operations, audience, spend, taxi } = await world();
  const scope = audience.scope;
  const first = await spend("2026-11-10", 3250, taxi.id, "Táxi");
  const attached = await operations.attachReceipt(audience, {
    transactionId: first.id,
    fileName: "nota.jpg",
    contentType: "image/jpeg",
    content: new Uint8Array([1]),
  });
  if (!attached.ok) throw new Error(attached.refused);
  const secondAgent = { ...scope, agentId: "agent-two" };
  const kept = await store.createCashbook(secondAgent, {
    ownerKind: "GROUP",
    ownerId: "family",
    name: "Outro agente",
    currency: "BRL",
  });
  const otherCustomer = { ...scope, tenantId: "another-customer" };
  const theirs = await store.createCashbook(otherCustomer, {
    ownerKind: "GROUP",
    ownerId: "family",
    name: "Outro cliente",
    currency: "BRL",
  });
  const erasure = new FinanceErasure(store, storage);
  expect(await erasure.eraseTenant(scope)).toBe(1);
  expect(storage.objects.size).toBe(0);
  expect(await store.getTransaction(scope, first.id)).toBeNull();
  expect(await store.getCashbook(secondAgent, kept.id)).toBeNull();
  expect((await store.getCashbook(otherCustomer, theirs.id))?.id).toBe(theirs.id);
  expect(await erasure.eraseTenant(scope)).toBe(0);
});

it("deletes the files before the rows: a storage that fails leaves the rows, and the second try leaves nothing", async () =>
{
  const { store, storage, operations, audience, spend, taxi } = await world();
  const spent = await spend("2026-11-10", 3250, taxi.id, "Táxi");
  const other = await spend("2026-11-11", 1000, taxi.id, "Outro");
  for (const transaction of [spent, other])
  {
    await operations.attachReceipt(audience, {
      transactionId: transaction.id,
      fileName: "nota.jpg",
      contentType: "image/jpeg",
      content: new Uint8Array([1]),
    });
  }
  const fails = { left: 2 };
  const delete_ = storage.delete.bind(storage);
  storage.delete = (keys) =>
  {
    if (fails.left > 0)
    {
      fails.left -= 1;
      return Promise.reject(new Error("storage down"));
    }
    return delete_(keys);
  };
  // One receipt of a transaction: its row stays when the storage fails, then both are gone.
  await expect(operations.deleteTransaction(audience, spent.id)).rejects.toThrow("storage down");
  expect(await store.getTransaction(audience.scope, spent.id)).not.toBeNull();
  expect(storage.objects.size).toBe(2);
  // The cashbook of a person: the same, through the erasure.
  const erasure = new FinanceErasure(store, storage);
  await expect(erasure.erasePerson(audience.scope, "p1")).rejects.toThrow("storage down");
  expect(await store.getTransaction(audience.scope, other.id)).not.toBeNull();
  expect((await store.receiptKeysOfPerson(audience.scope, "p1")).length).toBe(2);
  expect(await erasure.erasePerson(audience.scope, "p1")).toBe(2);
  expect(storage.objects.size).toBe(0);
  expect(await store.getTransaction(audience.scope, other.id)).toBeNull();
  expect(await store.receiptKeysOfPerson(audience.scope, "p1")).toEqual([]);
});
