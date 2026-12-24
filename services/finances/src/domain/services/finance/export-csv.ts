import type { FinanceAccount } from "../../entities/finance/finance-account.ts";
import type { FinanceTransaction, ReceiptSummary } from "../../entities/finance/finance-transaction.ts";
import { fromCents } from "./money.ts";

/** A cell that a spreadsheet could read as a formula is kept as text, and quotes are doubled. */
function cell(value: string): string
{
  const text = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return /[",\n\r]/u.test(text) ? `"${text.replaceAll("\"", "\"\"")}"` : text;
}

/** The name of an account as people say it, a subcategory after its category: "Carro › Combustível". */
export function accountPath(account: FinanceAccount, accounts: ReadonlyMap<string, FinanceAccount>): string
{
  const parent = account.parentAccountId === null ? undefined : accounts.get(account.parentAccountId);
  return parent === undefined ? account.name : `${parent.name} › ${account.name}`;
}

/** The transactions of a cashbook, one row each, with the names of their receipts, as a spreadsheet in CSV. */
export function transactionsCsv(
  currency: string,
  transactions: readonly FinanceTransaction[],
  accounts: ReadonlyMap<string, FinanceAccount>,
  receipts: readonly ReceiptSummary[],
): string
{
  const nameOf = (id: string | null): string =>
  {
    const account = id === null ? undefined : accounts.get(id);
    return account === undefined ? "" : accountPath(account, accounts);
  };
  const rows = transactions.map((transaction) =>
    [
      transaction.date,
      transaction.description,
      nameOf(transaction.fromAccountId),
      nameOf(transaction.toAccountId),
      fromCents(transaction.amountCents).toFixed(2),
      currency,
      transaction.status,
      transaction.tags.join(" "),
      receipts.filter(({ transactionId }) => transactionId === transaction.id).map(({ fileName }) => fileName)
        .join(" | "),
    ].map(cell).join(",")
  );
  return [
    ["Date", "Description", "From", "To", "Amount", "Currency", "Status", "Tags", "Receipts"].join(","),
    ...rows,
  ]
    .join("\n");
}
