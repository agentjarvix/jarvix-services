import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFinanceRepository } from "../../domain/repositories/finance/i-finance-repository.ts";
import type { IReceiptStorage } from "../../domain/repositories/finance/i-receipt-storage.ts";
import type { ISpreadsheetWriter } from "../../domain/repositories/finance/i-spreadsheet-writer.ts";
import { CardBillOperations } from "../../domain/services/finance/card-bill-operations.ts";
import type { CashbookAudience } from "../../domain/services/finance/cashbook-audience.ts";
import { type CategoryTotal, FinanceOperations } from "../../domain/services/finance/finance-operations.ts";
import { fromCents } from "../../domain/services/finance/money.ts";
import {
  AccountOutputSchema,
  BalancesOutputSchema,
  CardBillPlanOutputSchema,
  CashbookIdInputSchema,
  CashbookOutputSchema,
  CashbooksOutputSchema,
  type CategoryTotalView,
  ChangeCategoryInputSchema,
  ConfirmCardBillInputSchema,
  DeletedOutputSchema,
  FindTransactionsInputSchema,
  GetBalancesInputSchema,
  MonthlySummaryInputSchema,
  MonthlySummaryOutputSchema,
  NoInputSchema,
  PayBillInputSchema,
  PlanCardBillInputSchema,
  RecordInstallmentsInputSchema,
  SaveAccountInputSchema,
  SaveCashbookInputSchema,
  SavedTransactionOutputSchema,
  SaveTransactionInputSchema,
  SummaryOfferOutputSchema,
  TransactionIdInputSchema,
  TransactionOutputSchema,
  TransactionsOutputSchema,
} from "./finance-tool-schemas.ts";
import {
  accountView,
  answered,
  cashbookView,
  cents,
  type Refused,
  transactionView,
} from "./finance-views.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

export interface FinanceToolDependencies
{
  readonly repository: IFinanceRepository;
  readonly now: () => Date;
  readonly log: ResultLog;
  readonly storage: IReceiptStorage;
  readonly spreadsheets: ISpreadsheetWriter;
  /** The most the files of one export may have together. */
  readonly exportLimitBytes: number;
}

export const noPersonRefusal =
  "A call on nobody's behalf opens no cashbook; the application writes in the tenant's through its own door.";

/** A query returns at most this many transactions. */
const maximumFoundTransactions = 100;

interface BillPurchaseInput
{
  readonly date: string;
  readonly amount: number;
  readonly description: string;
}

interface BillInput
{
  readonly cashbookId: string;
  readonly cardAccountId: string;
  readonly billDueDate: string;
  readonly purchases: readonly BillPurchaseInput[];
}

function billOf(input: BillInput): Parameters<CardBillOperations["plan"]>[1]
{
  return {
    cashbookId: input.cashbookId,
    cardAccountId: input.cardAccountId,
    billDueDate: input.billDueDate,
    purchases: input.purchases.map((purchase) => ({
      date: purchase.date,
      amountCents: cents(purchase.amount),
      description: purchase.description,
    })),
  };
}

function withPerson<Result extends Record<string, unknown>>(
  audience: CashbookAudience | null,
  operation: (audience: CashbookAudience) => Promise<Result | Refused>,
): Promise<Result | Refused>
{
  return audience === null ? Promise.resolve({ refused: noPersonRefusal }) : operation(audience);
}

function categoryTotals(totals: readonly CategoryTotal[]): CategoryTotalView[]
{
  return totals.map((total) => ({
    category: accountView(total.category),
    total: fromCents(total.totalCents),
    subcategories: total.subcategories.map(({ account, amountCents }) => ({
      category: accountView(account),
      total: fromCents(amountCents),
    })),
  }));
}

/** The tools a run's model is offered at /mcp, for the cashbooks its call opens. */
export function registerFinanceTools(
  server: McpServer,
  audience: CashbookAudience | null,
  dependencies: FinanceToolDependencies,
): void
{
  const { repository, now, log, storage, spreadsheets } = dependencies;
  const operations = new FinanceOperations(repository, now, storage, spreadsheets);
  const cardBills = new CardBillOperations(repository);

  server.registerTool("list_cashbooks", {
    description:
      "List the cashbooks (\"caixas\") this conversation opens, each with its accounts and categories. In a group's conversation only that group's cashbooks open; in private, the person's own, their groups' and, when the application allowed it, the tenant's. Call it first to choose the cashbook and the accounts of what the person tells.",
    inputSchema: NoInputSchema,
    outputSchema: CashbooksOutputSchema,
  }, () =>
    sized(log, "list_cashbooks", () =>
      withPerson(audience, async (opened) => ({
        cashbooks: (await operations.listCashbooks(opened)).map(({ cashbook, accounts }) => ({
          cashbook: cashbookView(cashbook),
          accounts: accounts.map(accountView),
        })),
      }))));

  server.registerTool("save_cashbook", {
    description:
      "Open a cashbook (\"caixa\") in one currency, or get the one that already has that name. Only when none of the listed ones fits, such as a dollar cashbook for a trip.",
    inputSchema: SaveCashbookInputSchema,
    outputSchema: CashbookOutputSchema,
  }, (input) =>
    sized(log, "save_cashbook", () =>
      withPerson(audience, async (opened) =>
        answered(
          await operations.saveCashbook(opened, {
            ownerKind: input.owner === "ME" ? "PERSON" : input.owner,
            ...(input.groupId == null ? {} : { groupId: input.groupId }),
            name: input.name,
            currency: input.currency,
          }),
          (cashbook) => ({ cashbook: cashbookView(cashbook) }),
        ))));

  server.registerTool("save_finance_account", {
    description:
      "Create an account (money kept or owed) or a category (income or expense, with subcategories) in a cashbook, or get the one that already has that name. Create them as needed, with plain names; for a card, give its closing and due days.",
    inputSchema: SaveAccountInputSchema,
    outputSchema: AccountOutputSchema,
  }, (input) =>
    sized(log, "save_finance_account", () =>
      withPerson(audience, async (opened) =>
        answered(
          await operations.saveAccount(opened, {
            cashbookId: input.cashbookId,
            name: input.name,
            kind: input.kind,
            ...(input.parentAccountId == null ? {} : { parentAccountId: input.parentAccountId }),
            ...(input.cardClosingDay == null ? {} : { cardClosingDay: input.cardClosingDay }),
            ...(input.cardDueDay == null ? {} : { cardDueDay: input.cardDueDay }),
          }),
          (account) => ({ account: accountView(account) }),
        ))));

  server.registerTool("save_transaction", {
    description:
      "Record, or change, a movement of money from one account to another: an expense, an income, a bill with a due date, a transfer or paying a card's bill. A draft counts in no balance until the accounts are sure. Not for what the application sent: its amount and date change only through the application.",
    inputSchema: SaveTransactionInputSchema,
    outputSchema: SavedTransactionOutputSchema,
  }, (input) =>
    sized(log, "save_transaction", () =>
      withPerson(audience, async (opened) =>
        answered(
          await operations.saveTransaction(opened, {
            ...(input.transactionId == null ? {} : { transactionId: input.transactionId }),
            cashbookId: input.cashbookId,
            date: input.date,
            amountCents: cents(input.amount),
            ...(input.fromAccountId == null ? {} : { fromAccountId: input.fromAccountId }),
            ...(input.toAccountId == null ? {} : { toAccountId: input.toAccountId }),
            description: input.description ?? "",
            tags: input.tags ?? [],
            status: input.status,
            ...(input.reminderId == null ? {} : { reminderId: input.reminderId }),
          }),
          ({ transaction, needsReminder }) => ({ transaction: transactionView(transaction), needsReminder }),
        ))));

  server.registerTool(
    "delete_transaction",
    {
      description:
        "Delete a transaction the person made, when they say it was wrong. Never one the application sent.",
      inputSchema: TransactionIdInputSchema,
      outputSchema: DeletedOutputSchema,
    },
    (input) =>
      sized(
        log,
        "delete_transaction",
        () =>
          withPerson(
            audience,
            async (opened) =>
              answered(await operations.deleteTransaction(opened, input.transactionId), () => ({
                deleted: true,
              })),
          ),
      ),
  );

  server.registerTool(
    "change_transaction_category",
    {
      description:
        "Change the category of a transaction, including one the application sent: it is the only thing of those that a person changes.",
      inputSchema: ChangeCategoryInputSchema,
      outputSchema: TransactionOutputSchema,
    },
    (input) =>
      sized(log, "change_transaction_category", () =>
        withPerson(audience, async (opened) =>
          answered(
            await operations.changeCategory(opened, input.transactionId, input.categoryAccountId),
            (transaction) => ({ transaction: transactionView(transaction) }),
          ))),
  );

  server.registerTool("record_installments", {
    description:
      "Record a purchase in installments on a card, such as \"10x de 300\": it becomes that many scheduled expenses, one in each of as many consecutive bills of the card, starting at the bill the purchase falls into. The card needs its closing and due days.",
    inputSchema: RecordInstallmentsInputSchema,
    outputSchema: TransactionsOutputSchema,
  }, (input) =>
    sized(log, "record_installments", () =>
      withPerson(audience, async (opened) =>
        answered(
          await operations.recordInstallments(opened, {
            cashbookId: input.cashbookId,
            cardAccountId: input.cardAccountId,
            categoryAccountId: input.categoryAccountId,
            purchaseDate: input.purchaseDate,
            installmentCents: cents(input.installmentAmount),
            count: input.count,
            description: input.description,
            tags: input.tags ?? [],
          }),
          (transactions) => ({ transactions: transactions.map(transactionView) }),
        ))));

  server.registerTool("pay_bill", {
    description:
      "A scheduled bill was paid: it becomes a recorded expense, on the day it was paid. Not for what the application sent.",
    inputSchema: PayBillInputSchema,
    outputSchema: TransactionOutputSchema,
  }, (input) =>
    sized(log, "pay_bill", () =>
      withPerson(audience, async (opened) =>
        answered(
          await operations.payBill(opened, input.transactionId, input.paidDate),
          (transaction) => ({ transaction: transactionView(transaction) }),
        ))));

  server.registerTool("find_transactions", {
    description:
      "Find the transactions of a cashbook in a period, by status, account or words of the description, newest first. To answer \"quanto gastei com mercado em novembro?\" prefer get_balances or get_monthly_summary.",
    inputSchema: FindTransactionsInputSchema,
    outputSchema: TransactionsOutputSchema,
  }, (input) =>
    sized(log, "find_transactions", () =>
      withPerson(audience, async (opened) =>
        answered(
          await operations.findTransactions(opened, {
            cashbookId: input.cashbookId,
            period: {
              ...(input.from == null ? {} : { from: input.from }),
              ...(input.to == null ? {} : { to: input.to }),
            },
            ...(input.statuses == null ? {} : { statuses: input.statuses }),
            ...(input.accountId == null ? {} : { accountId: input.accountId }),
            ...(input.text == null ? {} : { text: input.text }),
            limit: maximumFoundTransactions + 1,
          }),
          (found) => ({
            transactions: found.slice(0, maximumFoundTransactions).map(transactionView),
            limited: found.length > maximumFoundTransactions,
          }),
        ))));

  server.registerTool("get_balances", {
    description:
      "How much each account and category holds, computed from the recorded transactions, for all time or a period: money kept, money owed, what came in by income category, what went out by expense category. Answers \"quanto tenho na conta?\" and \"quanto gastei com mercado em novembro?\".",
    inputSchema: GetBalancesInputSchema,
    outputSchema: BalancesOutputSchema,
  }, (input) =>
    sized(log, "get_balances", () =>
      withPerson(audience, async (opened) =>
        answered(
          await operations.balances(opened, input.cashbookId, {
            ...(input.from == null ? {} : { from: input.from }),
            ...(input.to == null ? {} : { to: input.to }),
          }),
          ({ cashbook, balances }) => ({
            currency: cashbook.currency,
            accounts: balances.map(({ account, amountCents }) => ({
              account: accountView(account),
              amount: fromCents(amountCents),
            })),
          }),
        ))));

  server.registerTool(
    "get_monthly_summary",
    {
      description:
        "The income and the expenses by category of a month, computed from the recorded transactions. It can always be asked for.",
      inputSchema: MonthlySummaryInputSchema,
      outputSchema: MonthlySummaryOutputSchema,
    },
    (input) =>
      sized(
        log,
        "get_monthly_summary",
        () =>
          withPerson(
            audience,
            async (opened) =>
              answered(await operations.monthlySummary(opened, input.cashbookId, input.month), (summary) => ({
                month: summary.month,
                currency: summary.currency,
                income: categoryTotals(summary.income),
                expenses: categoryTotals(summary.expenses),
              })),
          ),
      ),
  );

  server.registerTool(
    "offer_monthly_summary",
    {
      description:
        "Ask whether the monthly summary is due to be offered: it is offered once per cashbook, at the end of the first month with transactions. When offered is true, offer it to the person; if they accept, make a monthly recurring Reminder for it. It is never offered twice.",
      inputSchema: CashbookIdInputSchema,
      outputSchema: SummaryOfferOutputSchema,
    },
    (input) =>
      sized(
        log,
        "offer_monthly_summary",
        () =>
          withPerson(
            audience,
            async (opened) =>
              answered(await operations.offerMonthlySummary(opened, input.cashbookId), (offer) => ({
                offered: offer.offered,
                ...(offer.month === undefined ? {} : { month: offer.month }),
              })),
          ),
      ),
  );

  server.registerTool(
    "plan_card_bill",
    {
      description:
        "Compare the purchases read from a card bill's PDF with the cashbook, and give the bill's total. Writes nothing. Show the person the total and ask for an OK. Each purchase is NEW, TOLD (already in the cashbook), INSTALLMENT (already scheduled for this bill) or UNCLEAR: ask the person whether an UNCLEAR one is the same purchase.",
      inputSchema: PlanCardBillInputSchema,
      outputSchema: CardBillPlanOutputSchema,
    },
    (input) =>
      sized(
        log,
        "plan_card_bill",
        () =>
          withPerson(
            audience,
            async (opened) =>
              answered(await cardBills.plan(opened, billOf(input)), (plan) => ({
                total: fromCents(plan.totalCents),
                purchases: plan.purchases.map(({ index, match }) =>
                  match.kind === "NEW"
                    ? { index, match: match.kind }
                    : match.kind === "UNCLEAR"
                    ? { index, match: match.kind, candidateIds: [...match.candidateIds] }
                    : { index, match: match.kind, transactionId: match.transactionId }
                ),
                unclear: [...plan.unclear],
              })),
          ),
      ),
  );

  server.registerTool("confirm_card_bill", {
    description:
      "Record a card bill after the person said OK to its total: every purchase enters the cashbook, except the ones already told, and an installment already scheduled for this bill becomes a recorded expense. With ok false nothing changes. Answer every UNCLEAR purchase first.",
    inputSchema: ConfirmCardBillInputSchema,
    outputSchema: TransactionsOutputSchema,
  }, (input) =>
    sized(log, "confirm_card_bill", () =>
      withPerson(audience, async (opened) =>
        answered(
          await cardBills.confirm(opened, {
            ...billOf(input),
            purchases: input.purchases.map((purchase) => ({
              date: purchase.date,
              amountCents: cents(purchase.amount),
              description: purchase.description,
              ...(purchase.categoryAccountId == null
                ? {}
                : { categoryAccountId: purchase.categoryAccountId }),
            })),
            ok: input.ok,
            approvedTotalCents: cents(input.approvedTotal),
            answers: input.answers ?? [],
          }),
          ({ recorded }) => ({ transactions: recorded.map(transactionView) }),
        ))));
}
