import type { FinanceTransaction } from "../../entities/finance/finance-transaction.ts";

/** One line read from a card bill. A purchase is positive; money the bill gives back, such as a refund, is negative. */
export interface BillPurchase
{
  readonly date: string;
  readonly amountCents: number;
  readonly description: string;
}

/**
 * What a purchase of the bill is against what the cashbook already has:
 * NEW enters; TOLD is a purchase already told, so it does not enter again; INSTALLMENT is an installment already
 * scheduled for this bill, which becomes a recorded expense; UNCLEAR may be either, and the person is asked.
 */
export type BillPurchaseMatch = NewMatch | TransactionMatch | UnclearMatch;

export interface NewMatch
{
  readonly kind: "NEW";
}

export interface TransactionMatch
{
  readonly kind: "TOLD" | "INSTALLMENT";
  readonly transactionId: string;
}

export interface UnclearMatch
{
  readonly kind: "UNCLEAR";
  readonly candidateIds: readonly string[];
}

function words(text: string): ReadonlySet<string>
{
  return new Set(
    text.normalize("NFD").replaceAll(/\p{Diacritic}/gu, "").toLowerCase().split(/[^a-z0-9]+/u).filter((
      word,
    ) => word.length > 1),
  );
}

/** True when the two descriptions share a word: "Mercado Central" and "MERCADO CENTRAL SP" are the same place. */
function sameDescription(first: string, second: string): boolean
{
  const left = words(first);
  return [...words(second)].some((word) => left.has(word));
}

/**
 * Matches the purchases of one card bill with what the cashbook has on that card. An installment is found by its bill; a
 * purchase already told by its date and amount. The same amount and date with different words, or the same words and
 * amount on another day, are unclear: two purchases may look alike, and only the person knows.
 */
export function matchBillPurchases(
  purchases: readonly BillPurchase[],
  scheduled: readonly FinanceTransaction[],
  told: readonly FinanceTransaction[],
  cardAccountId: string,
): readonly BillPurchaseMatch[]
{
  const taken = new Set<string>();
  return purchases.map((purchase): BillPurchaseMatch =>
  {
    // A line that gives money back is compared with what went back to the card, a purchase with what the card paid.
    const gives = purchase.amountCents < 0;
    const sameAmount = told.filter((candidate) =>
      !taken.has(candidate.id) && candidate.amountCents === Math.abs(purchase.amountCents)
      && (gives ? candidate.toAccountId === cardAccountId : candidate.fromAccountId === cardAccountId)
    );
    // A purchase already told, the same day for the same amount and place, is that one before any installment.
    const alike = sameAmount.find((candidate) =>
      candidate.date === purchase.date && sameDescription(candidate.description, purchase.description)
    );
    if (alike !== undefined)
    {
      taken.add(alike.id);
      return { kind: "TOLD", transactionId: alike.id };
    }
    const installments = gives
      ? []
      : scheduled.filter((candidate) =>
        !taken.has(candidate.id) && candidate.amountCents === purchase.amountCents
      );
    const sure = installments.find((candidate) =>
      sameDescription(candidate.description, purchase.description)
    );
    if (sure !== undefined)
    {
      taken.add(sure.id);
      return { kind: "INSTALLMENT", transactionId: sure.id };
    }
    const maybe = [
      ...installments,
      ...sameAmount.filter((candidate) =>
        candidate.date === purchase.date || sameDescription(candidate.description, purchase.description)
      ),
    ];
    return maybe.length > 0 ? { kind: "UNCLEAR", candidateIds: maybe.map((candidate) => candidate.id) } : {
      kind: "NEW",
    };
  });
}
