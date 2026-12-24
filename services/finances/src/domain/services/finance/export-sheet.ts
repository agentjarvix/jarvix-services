import type { Cashbook } from "../../entities/finance/cashbook.ts";
import type { FinanceAccount } from "../../entities/finance/finance-account.ts";
import type { FinanceTransaction, Receipt } from "../../entities/finance/finance-transaction.ts";
import type { Sheet, SheetCell } from "../../repositories/finance/i-spreadsheet-writer.ts";
import { fromCents } from "./money.ts";

/** The titles of the spreadsheet, in the person's language. */
interface ExportTitles
{
  readonly sheet: string;
  readonly date: string;
  readonly description: string;
  readonly from: string;
  readonly to: string;
  readonly amount: string;
  readonly currency: string;
  readonly status: string;
  readonly tags: string;
  readonly receipts: string;
  readonly statuses: Readonly<Record<FinanceTransaction["status"], string>>;
}

const englishTitles: ExportTitles = {
  sheet: "Transactions",
  date: "Date",
  description: "Description",
  from: "From",
  to: "To",
  amount: "Amount",
  currency: "Currency",
  status: "Status",
  tags: "Tags",
  receipts: "Receipts",
  statuses: { DRAFT: "Draft", SCHEDULED: "Scheduled", RECORDED: "Recorded", CANCELLED: "Cancelled" },
};

const titlesByLanguage: Readonly<Record<string, ExportTitles>> = {
  en: englishTitles,
  pt: {
    sheet: "Lançamentos",
    date: "Data",
    description: "Descrição",
    from: "Origem",
    to: "Destino",
    amount: "Valor",
    currency: "Moeda",
    status: "Situação",
    tags: "Etiquetas",
    receipts: "Comprovantes",
    statuses: { DRAFT: "Rascunho", SCHEDULED: "Agendado", RECORDED: "Registrado", CANCELLED: "Cancelado" },
  },
  es: {
    sheet: "Movimientos",
    date: "Fecha",
    description: "Descripción",
    from: "Origen",
    to: "Destino",
    amount: "Importe",
    currency: "Moneda",
    status: "Estado",
    tags: "Etiquetas",
    receipts: "Comprobantes",
    statuses: { DRAFT: "Borrador", SCHEDULED: "Programado", RECORDED: "Registrado", CANCELLED: "Cancelado" },
  },
};

/** The titles for a locale such as "pt-BR": by its language, English when the language is not one the service writes. */
export function exportTitles(locale: string): ExportTitles
{
  return titlesByLanguage[locale.split("-")[0]?.toLowerCase() ?? "en"] ?? englishTitles;
}

export interface ExportedFile
{
  readonly fileName: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

export const xlsxContentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** The name of a receipt's file inside the archive the export brings beside the spreadsheet. */
export function receiptArchivePath(receipt: Receipt): string
{
  const name = receipt.fileName.replaceAll(/[\\/:*?"<>|]/gu, "_").slice(0, 120);
  return `receipts/${receipt.id}-${name}`;
}

/** The name of an account as people say it, a subcategory after its category: "Carro › Combustível". */
export function accountPath(account: FinanceAccount, accounts: ReadonlyMap<string, FinanceAccount>): string
{
  const parent = account.parentAccountId === null ? undefined : accounts.get(account.parentAccountId);
  return parent === undefined ? account.name : `${parent.name} › ${account.name}`;
}

const columnWidths = [12, 36, 24, 24, 14, 8, 12, 20, 48];

/**
 * The transactions of a cashbook, one row each, as a sheet. Dates are dates and amounts are numbers, a refund is a
 * negative one, and the receipts column names the file of each receipt inside the archive.
 */
export function transactionsSheet(
  cashbook: Cashbook,
  transactions: readonly FinanceTransaction[],
  accounts: ReadonlyMap<string, FinanceAccount>,
  receipts: readonly Receipt[],
  locale: string,
): Sheet
{
  const titles = exportTitles(locale);
  const nameOf = (id: string | null): string =>
  {
    const account = id === null ? undefined : accounts.get(id);
    return account === undefined ? "" : accountPath(account, accounts);
  };
  const text = (value: string): SheetCell => ({ kind: "TEXT", value });
  const header = [
    titles.date,
    titles.description,
    titles.from,
    titles.to,
    titles.amount,
    titles.currency,
    titles.status,
    titles.tags,
    titles.receipts,
  ].map((value): SheetCell => ({ kind: "TEXT", value, bold: true }));
  const rows = transactions.map((transaction): readonly SheetCell[] => [
    { kind: "DAY", value: transaction.date },
    text(transaction.description),
    text(nameOf(transaction.fromAccountId)),
    text(nameOf(transaction.toAccountId)),
    {
      kind: "NUMBER",
      value: fromCents(transaction.refundOfId === null ? transaction.amountCents : -transaction.amountCents),
    },
    text(cashbook.currency),
    text(titles.statuses[transaction.status]),
    text(transaction.tags.join(" ")),
    text(
      receipts.filter(({ transactionId }) => transactionId === transaction.id).map(receiptArchivePath).join(
        "\n",
      ),
    ),
  ]);
  return { name: titles.sheet, columnWidths, rows: [header, ...rows] };
}

/** The name of the spreadsheet file of a cashbook. */
export function spreadsheetFileName(cashbook: Cashbook): string
{
  return `${cashbook.name}.xlsx`.replaceAll(/[\\/:*?"<>|]/gu, "_");
}
