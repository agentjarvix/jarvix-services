import { McpFileSchema } from "@agentjarvix/sdk/mcp";
import { z } from "zod";
import {
  AccountViewSchema,
  AmountSchema,
  CashbookViewSchema,
  ReceiptViewSchema,
  SignedAmountSchema,
  TransactionViewSchema,
} from "./finance-views.ts";

export const IdSchema = z.uuid();
export const DateSchema = z.iso.date();
export const MonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u, "A month such as 2026-11");
export const NameSchema = z.string().trim().min(1).max(200);
export const TagsSchema = z.array(z.string().trim().min(1).max(100)).max(50);
export const StatusSchema = z.enum(["DRAFT", "SCHEDULED", "RECORDED", "CANCELLED"]);
export const CurrencySchema = z.string().regex(/^[A-Z]{3}$/u);
export const AccountKindSchema = z.enum(["MONEY", "DEBT", "INCOME", "EXPENSE"]);
export const ExternalIdSchema = z.string().min(1).max(200).describe(
  "The platform's own id of this payment or refund. Sent again, it is still one transaction.",
);
const RefusedSchema = z.string().optional().describe("Why it was refused, in words to tell the person.");

export const NoInputSchema = z.strictObject({});

export const SaveCashbookInputSchema = z.strictObject({
  owner: z.enum(["ME", "GROUP", "TENANT"]).describe(
    "Whose cashbook (\"caixa\"): the person's own, a group's, or the agent's own, which only some people may open.",
  ),
  groupId: z.string().min(1).max(200).nullable().optional().describe(
    "For a group's cashbook: the group's id.",
  ),
  name: NameSchema.describe("A plain name, such as \"Casa\" or \"Empresa\"."),
  currency: CurrencySchema.describe(
    "One currency for the whole cashbook, such as BRL or USD. A purchase in another currency goes to a cashbook of that currency.",
  ),
});

export const SaveAccountInputSchema = z.strictObject({
  cashbookId: IdSchema,
  name: NameSchema.describe("A plain name, such as \"Nubank\", \"Mercado\" or \"Combustível\"."),
  kind: AccountKindSchema.describe(
    "MONEY: money kept (bank, cash, amount to receive). DEBT: money owed (card, loan, amount to pay). INCOME: a category money comes from. EXPENSE: a category money goes to.",
  ),
  parentAccountId: IdSchema.nullable().optional().describe(
    "For a subcategory such as Carro › Combustível: the id of its category, of the same kind.",
  ),
  cardClosingDay: z.int().min(1).max(28).nullable().optional().describe(
    "For a card: the day its bill closes.",
  ),
  cardDueDay: z.int().min(1).max(28).nullable().optional().describe("For a card: the day its bill is due."),
});

export const SaveTransactionInputSchema = z.strictObject({
  transactionId: IdSchema.nullable().optional().describe(
    "The id of a transaction to change; null to add one.",
  ),
  cashbookId: IdSchema,
  date: DateSchema.describe("The local date of the movement, or the due date of a bill."),
  amount: AmountSchema,
  fromAccountId: IdSchema.nullable().optional().describe(
    "Where the money comes from: salary from an income category into the bank; a card purchase from the card; a bill payment from the bank. Null only for a draft.",
  ),
  toAccountId: IdSchema.nullable().optional().describe(
    "Where the money goes to: an expense category for a purchase, the card for paying its bill. Null only for a draft.",
  ),
  description: z.string().trim().max(500).nullable().optional(),
  tags: TagsSchema.nullable().optional(),
  status: z.enum(["DRAFT", "SCHEDULED", "RECORDED"]).describe(
    "DRAFT while the accounts are unsure: it counts in no balance. RECORDED once it happened: it counts. SCHEDULED for a bill with a due date: it counts when paid.",
  ),
  reminderId: z.string().min(1).max(200).nullable().optional().describe(
    "The id of the Reminder made for a scheduled bill, once the Runtime made it.",
  ),
});

export const TransactionIdInputSchema = z.strictObject({ transactionId: IdSchema });

export const ChangeCategoryInputSchema = z.strictObject({
  transactionId: IdSchema,
  categoryAccountId: IdSchema,
});

export const RecordInstallmentsInputSchema = z.strictObject({
  cashbookId: IdSchema,
  cardAccountId: IdSchema,
  categoryAccountId: IdSchema.describe("The expense category."),
  purchaseDate: DateSchema,
  installmentAmount: AmountSchema.describe("The amount of each installment, such as 300 for \"10x de 300\"."),
  count: z.int().min(2).max(120),
  description: z.string().trim().min(1).max(500),
  tags: TagsSchema.nullable().optional(),
});

export const PayBillInputSchema = z.strictObject({ transactionId: IdSchema, paidDate: DateSchema });

export const FindTransactionsInputSchema = z.strictObject({
  cashbookId: IdSchema,
  from: DateSchema.nullable().optional(),
  to: DateSchema.nullable().optional(),
  statuses: z.array(StatusSchema).nullable().optional().describe("Every status when null."),
  accountId: IdSchema.nullable().optional(),
  text: z.string().trim().min(1).nullable().optional(),
});

export const GetBalancesInputSchema = z.strictObject({
  cashbookId: IdSchema,
  from: DateSchema.nullable().optional(),
  to: DateSchema.nullable().optional(),
});

export const MonthlySummaryInputSchema = z.strictObject({ cashbookId: IdSchema, month: MonthSchema });
export const CashbookIdInputSchema = z.strictObject({ cashbookId: IdSchema });

const BillPurchaseSchema = z.strictObject({
  date: DateSchema,
  amount: SignedAmountSchema.describe(
    "The amount as the bill shows it: positive for a purchase, negative for money the bill gives back, such as a refund.",
  ),
  description: z.string().trim().min(1).max(500),
});

export const PlanCardBillInputSchema = z.strictObject({
  cashbookId: IdSchema,
  cardAccountId: IdSchema,
  billDueDate: DateSchema.describe("The due date printed on the bill."),
  purchases: z.array(BillPurchaseSchema).min(1).max(1000),
});

const UnclearAnswerSchema = z.strictObject({
  index: z.int().min(0),
  sameAsTransactionId: IdSchema.nullable().describe(
    "The transaction it is the same as, or null when it is another.",
  ),
});

const ConfirmPurchaseSchema = BillPurchaseSchema.extend({
  categoryAccountId: IdSchema.nullable().optional().describe(
    "The expense category of this line, in the cashbook's own categories. Required for every line that is not already in the cashbook: ask the person when unsure.",
  ),
});

export const ConfirmCardBillInputSchema = z.strictObject({
  cashbookId: IdSchema,
  cardAccountId: IdSchema,
  billDueDate: DateSchema.describe("The due date printed on the bill."),
  purchases: z.array(ConfirmPurchaseSchema).min(1).max(1000),
  ok: z.boolean().describe("The person's OK to the total."),
  approvedTotal: SignedAmountSchema.describe("The total the person saw and approved, as the bill shows it."),
  answers: z.array(UnclearAnswerSchema).nullable().optional(),
});

export const SendTransactionInputSchema = z.strictObject({
  externalId: ExternalIdSchema,
  cashbookId: IdSchema,
  date: DateSchema,
  amount: AmountSchema,
  fromAccountId: IdSchema,
  toAccountId: IdSchema,
  description: z.string().trim().max(500).nullable().optional(),
  tags: TagsSchema.nullable().optional(),
});

export const SaveAgentCashbookInputSchema = z.strictObject({ name: NameSchema, currency: CurrencySchema });

export const SaveAgentAccountInputSchema = z.strictObject({
  cashbookId: IdSchema,
  name: NameSchema,
  kind: AccountKindSchema,
  parentAccountId: IdSchema.nullable().optional(),
  cardClosingDay: z.int().min(1).max(28).nullable().optional(),
  cardDueDay: z.int().min(1).max(28).nullable().optional(),
});

export const ErasePersonInputSchema = z.strictObject({
  personId: z.string().min(1).max(200).describe("The person who was erased."),
});
export const EraseGroupInputSchema = z.strictObject({
  groupId: z.string().min(1).max(200).describe("The group that was erased."),
});
export const EraseAgentInputSchema = z.strictObject({});
export const ErasedOutputSchema = z.strictObject({
  receiptsErased: z.number().int().describe("How many receipt files went with the cashbooks."),
});

export const CancelTransactionInputSchema = z.strictObject({ externalId: ExternalIdSchema });

export const RefundTransactionInputSchema = z.strictObject({
  originalExternalId: z.string().min(1).max(200).describe("The id of the transaction that is given back."),
  externalId: ExternalIdSchema,
  date: DateSchema.describe("The day the money went back."),
  amount: AmountSchema.describe("The amount returned, up to what was not returned yet."),
  description: z.string().trim().max(500).nullable().optional(),
});

export const ChangeSentTransactionInputSchema = z.strictObject({
  externalId: ExternalIdSchema,
  date: DateSchema.nullable().optional(),
  amount: AmountSchema.nullable().optional(),
});

/** What a tool answers: what it gives, or why it was refused; one of the two. */
export const CashbooksOutputSchema = z.strictObject({
  cashbooks: z.array(z.strictObject({ cashbook: CashbookViewSchema, accounts: z.array(AccountViewSchema) }))
    .optional(),
  refused: RefusedSchema,
});
export const CashbookOutputSchema = z.strictObject({
  cashbook: CashbookViewSchema.optional(),
  refused: RefusedSchema,
});
export const AccountOutputSchema = z.strictObject({
  account: AccountViewSchema.optional(),
  refused: RefusedSchema,
});
export const TransactionOutputSchema = z.strictObject({
  transaction: TransactionViewSchema.optional(),
  refused: RefusedSchema,
});
export const SavedTransactionOutputSchema = z.strictObject({
  transaction: TransactionViewSchema.optional(),
  needsReminder: z.boolean().optional().describe(
    "True for a scheduled bill with no Reminder yet: make one before its due date and save its id.",
  ),
  refused: RefusedSchema,
});
export const SentTransactionOutputSchema = z.strictObject({
  transaction: TransactionViewSchema.optional(),
  created: z.boolean().optional().describe("False when the platform had sent it before."),
  refused: RefusedSchema,
});
export const TransactionsOutputSchema = z.strictObject({
  transactions: z.array(TransactionViewSchema).optional(),
  limited: z.boolean().optional(),
  refused: RefusedSchema,
});
export const DeletedOutputSchema = z.strictObject({
  deleted: z.boolean().optional(),
  refused: RefusedSchema,
});
export const BalancesOutputSchema = z.strictObject({
  currency: z.string().optional(),
  accounts: z.array(z.strictObject({ account: AccountViewSchema, amount: z.number() })).optional(),
  refused: RefusedSchema,
});

const CategoryTotalViewSchema = z.strictObject({
  category: AccountViewSchema,
  total: z.number(),
  subcategories: z.array(z.strictObject({ category: AccountViewSchema, total: z.number() })),
});
export type CategoryTotalView = z.infer<typeof CategoryTotalViewSchema>;

export const MonthlySummaryOutputSchema = z.strictObject({
  month: z.string().optional(),
  currency: z.string().optional(),
  income: z.array(CategoryTotalViewSchema).optional(),
  expenses: z.array(CategoryTotalViewSchema).optional(),
  refused: RefusedSchema,
});

export const SummaryOfferOutputSchema = z.strictObject({
  offered: z.boolean().optional(),
  month: z.string().optional(),
  refused: RefusedSchema,
});

export const CardBillPlanOutputSchema = z.strictObject({
  total: z.number().optional(),
  purchases: z.array(z.strictObject({
    index: z.int(),
    match: z.enum(["NEW", "TOLD", "INSTALLMENT", "UNCLEAR"]),
    transactionId: z.uuid().optional(),
    candidateIds: z.array(z.uuid()).optional(),
  })).optional(),
  unclear: z.array(z.int()).optional(),
  refused: RefusedSchema,
});

export const AttachReceiptInputSchema = z.strictObject({
  transactionId: IdSchema,
  file: McpFileSchema.describe(
    "The photo or PDF of the receipt, which the client fills in from the file the person sent.",
  ),
  readAmount: AmountSchema.nullable().optional().describe(
    "The amount read from the receipt, when it was read.",
  ),
  readDate: DateSchema.nullable().optional().describe("The date read from the receipt, when it was read."),
  readMerchant: z.string().trim().min(1).max(200).nullable().optional().describe(
    "The merchant read from the receipt, when it was read.",
  ),
});
export const ReceiptIdInputSchema = z.strictObject({ receiptId: IdSchema });
export const ExportCashbookInputSchema = z.strictObject({
  cashbookId: IdSchema,
  from: DateSchema.describe("The first day of the period."),
  to: DateSchema.describe("The last day of the period."),
  locale: z.string().trim().min(2).max(35).nullable().optional().describe(
    "The person's language, such as pt-BR, for the titles of the spreadsheet. English when it is not one of pt, es or en.",
  ),
});
// The file is in the result's content, never in these outputs: a client that does not take it apart would show the
// model the whole file.
export const ReceiptOutputSchema = z.strictObject({
  receipt: ReceiptViewSchema.optional(),
  refused: RefusedSchema,
});
export const ExportOutputSchema = z.strictObject({
  fileName: z.string().optional(),
  receipts: z.number().int().optional().describe("How many receipt files the archive holds."),
  refused: RefusedSchema,
});
