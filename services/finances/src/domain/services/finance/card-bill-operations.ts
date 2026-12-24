import type {
  FinanceTransaction,
  NewFinanceTransaction,
} from "../../entities/finance/finance-transaction.ts";
import type { IFinanceRepository } from "../../repositories/finance/i-finance-repository.ts";
import { type BillPurchase, type BillPurchaseMatch, matchBillPurchases } from "./card-bill-matching.ts";
import type { CashbookAudience } from "./cashbook-audience.ts";
import { saveAccountIn } from "./finance-operations.ts";
import { accountNotFound, accountsOf, openCashbook } from "./finance-support.ts";
import { addMonths, daysBetween } from "./local-date.ts";
import { done, type Outcome, refuse } from "./outcome.ts";

export interface CardBillInput
{
  readonly cashbookId: string;
  readonly cardAccountId: string;
  /** The due date of the bill, as it says. */
  readonly billDueDate: string;
  readonly purchases: readonly BillPurchase[];
}

export interface PlannedPurchase
{
  readonly index: number;
  readonly purchase: BillPurchase;
  readonly match: BillPurchaseMatch;
}

export interface CardBillPlan
{
  readonly totalCents: number;
  readonly purchases: readonly PlannedPurchase[];
  /** The purchases only the person can tell apart. */
  readonly unclear: readonly number[];
}

/** The person's answer for a purchase that looked like one the cashbook has: it is that one, or it is another. */
export interface UnclearAnswer
{
  readonly index: number;
  readonly sameAsTransactionId: string | null;
}

export interface ConfirmCardBillInput extends CardBillInput
{
  /** The person's OK. Without it nothing is recorded. */
  readonly ok: boolean;
  /** The total the person saw and approved. */
  readonly approvedTotalCents: number;
  readonly answers: readonly UnclearAnswer[];
  readonly categoryAccountId?: string;
}

export interface CardBillResult
{
  readonly recorded: readonly FinanceTransaction[];
}

/** The category of a purchase nobody sorted. */
const fallbackCategory = "Outros";

/** The card bill in PDF, already read: it shows its total and asks for an OK, and without it nothing is recorded. */
export class CardBillOperations
{
  constructor(private readonly repository: IFinanceRepository)
  {}

  async plan(audience: CashbookAudience, input: CardBillInput): Promise<Outcome<CardBillPlan>>
  {
    const cashbook = await openCashbook(this.repository, audience, input.cashbookId);
    if (!cashbook.ok) return cashbook;
    const accounts = await accountsOf(this.repository, audience.scope, input.cashbookId);
    const card = accounts.get(input.cardAccountId);
    if (card === undefined) return refuse(accountNotFound);
    if (card.kind !== "DEBT") return refuse("A card bill is of a card.");
    if (input.purchases.length === 0) return refuse("The bill has no purchases.");
    const dates = input.purchases.map(({ date }) => date).sort();
    const first = dates[0];
    const last = dates[dates.length - 1];
    if (first === undefined || last === undefined) return refuse("The bill has no purchases.");
    const scheduled = await this.scheduledNear(audience, input);
    const told = await this.repository.findTransactions(audience.scope, input.cashbookId, {
      from: first,
      to: last,
      statuses: ["RECORDED", "DRAFT"],
      accountId: card.id,
      limit: 5000,
    });
    const matches = matchBillPurchases(input.purchases, scheduled, told, card.id);
    const purchases = input.purchases.map((purchase, index): PlannedPurchase => ({
      index,
      purchase,
      match: matches[index] ?? { kind: "NEW" },
    }));
    return done({
      totalCents: input.purchases.reduce((total, { amountCents }) => total + amountCents, 0),
      purchases,
      unclear: purchases.filter(({ match }) => match.kind === "UNCLEAR").map(({ index }) => index),
    });
  }

  async confirm(audience: CashbookAudience, input: ConfirmCardBillInput): Promise<Outcome<CardBillResult>>
  {
    const planned = await this.plan(audience, input);
    if (!planned.ok) return planned;
    if (!input.ok) return done({ recorded: [] });
    const plan = planned.value;
    if (plan.totalCents !== input.approvedTotalCents)
    {
      return refuse("The total the person approved is not the total of these purchases.");
    }
    const answers = new Map(input.answers.map((answer) => [answer.index, answer.sameAsTransactionId]));
    const unanswered = plan.unclear.filter((index) => !answers.has(index));
    if (unanswered.length > 0)
    {
      return refuse(`Ask the person about the purchases ${unanswered.join(", ")} first.`);
    }
    const category = await this.category(audience, input);
    if (!category.ok) return category;
    const scheduledIds = new Set((await this.scheduledNear(audience, input)).map(({ id }) => id));
    const inserts: NewFinanceTransaction[] = [];
    const recordIds = new Set<string>();
    for (const { index, purchase, match } of plan.purchases)
    {
      if (match.kind === "TOLD") continue;
      if (match.kind === "INSTALLMENT")
      {
        recordIds.add(match.transactionId);
        continue;
      }
      const sameAs = match.kind === "UNCLEAR" ? answers.get(index) ?? null : null;
      if (match.kind === "UNCLEAR" && sameAs !== null)
      {
        if (!match.candidateIds.includes(sameAs))
        {
          return refuse(`The purchase ${String(index)} cannot be that transaction.`);
        }
        if (scheduledIds.has(sameAs)) recordIds.add(sameAs);
      }
      else
      {
        // A line that gives money back goes the other way, from the category to the card, for the amount it returns.
        const gives = purchase.amountCents < 0;
        inserts.push({
          cashbookId: input.cashbookId,
          date: purchase.date,
          amountCents: Math.abs(purchase.amountCents),
          fromAccountId: gives ? category.value : input.cardAccountId,
          toAccountId: gives ? input.cardAccountId : category.value,
          description: purchase.description,
          tags: [],
          status: "RECORDED",
          origin: "PERSON",
          externalId: null,
          refundOfId: null,
          billDueDate: input.billDueDate,
          reminderId: null,
          createdById: audience.actorId,
        });
      }
    }
    return done({
      recorded: await this.repository.applyCardBill(
        audience.scope,
        inserts,
        [...recordIds],
        input.billDueDate,
      ),
    });
  }

  /**
   * The installments scheduled for the bill of the PDF and for the bills before and after it: banks differ about which
   * bill a purchase belongs to, so what the bill says wins. The nearest bill comes first.
   */
  private async scheduledNear(
    audience: CashbookAudience,
    input: CardBillInput,
  ): Promise<readonly FinanceTransaction[]>
  {
    const found = await this.repository.findTransactions(audience.scope, input.cashbookId, {
      statuses: ["SCHEDULED"],
      accountId: input.cardAccountId,
      billDueFrom: addMonths(input.billDueDate, -1),
      billDueTo: addMonths(input.billDueDate, 1),
      limit: 1000,
    });
    const distance = (transaction: FinanceTransaction): number =>
      Math.abs(daysBetween(input.billDueDate, transaction.billDueDate ?? input.billDueDate));
    return [...found].sort((first, second) => distance(first) - distance(second));
  }

  private async category(audience: CashbookAudience, input: ConfirmCardBillInput): Promise<Outcome<string>>
  {
    if (input.categoryAccountId !== undefined)
    {
      const accounts = await accountsOf(this.repository, audience.scope, input.cashbookId);
      return accounts.get(input.categoryAccountId)?.kind === "EXPENSE"
        ? done(input.categoryAccountId)
        : refuse(accountNotFound);
    }
    const saved = await saveAccountIn(this.repository, audience.scope, {
      cashbookId: input.cashbookId,
      name: fallbackCategory,
      kind: "EXPENSE",
    });
    return saved.ok ? done(saved.value.id) : saved;
  }
}
