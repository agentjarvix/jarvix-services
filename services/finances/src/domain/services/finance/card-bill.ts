import { addMonths, dayOf, firstDayOfMonth, monthOf } from "./local-date.ts";

/**
 * The due date of the card bill a purchase falls into: a purchase on or before the closing day is in the bill that closes
 * that month; a later one is in the next. The bill is due on its due day, in the closing month when that day comes after
 * the closing day, and in the month after otherwise.
 */
export function billDueDateFor(purchaseDate: string, closingDay: number, dueDay: number): string
{
  const closingMonth = dayOf(purchaseDate) <= closingDay ? firstDayOfMonth(monthOf(purchaseDate)) : addMonths(
    firstDayOfMonth(monthOf(purchaseDate)),
    1,
  );
  const dueMonth = dueDay > closingDay ? closingMonth : addMonths(closingMonth, 1);
  return `${monthOf(dueMonth)}-${String(dueDay).padStart(2, "0")}`;
}

/** The due dates of consecutive bills, starting at the one a purchase falls into. */
export function consecutiveBillDueDates(firstDueDate: string, count: number): readonly string[]
{
  return Array.from({ length: count }, (_, index) => addMonths(firstDueDate, index));
}
