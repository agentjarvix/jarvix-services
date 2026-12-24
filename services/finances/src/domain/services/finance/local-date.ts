/** Local dates are text, "YYYY-MM-DD"; no time zone enters their arithmetic. */
const pattern = /^(\d{4})-(\d{2})-(\d{2})$/u;

interface DateParts
{
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function parts(date: string): DateParts
{
  const match = pattern.exec(date);
  if (match === null) throw new Error(`Not a local date: ${date}`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function daysInMonth(year: number, month: number): number
{
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function format(year: number, month: number, day: number): string
{
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The same day some months later; a day the month lacks becomes its last day. */
export function addMonths(date: string, months: number): string
{
  const { year, month, day } = parts(date);
  const index = year * 12 + (month - 1) + months;
  const newYear = Math.floor(index / 12);
  const newMonth = (index % 12) + 1;
  return format(newYear, newMonth, Math.min(day, daysInMonth(newYear, newMonth)));
}

/** The month of a date, "YYYY-MM". */
export function monthOf(date: string): string
{
  return date.slice(0, 7);
}

export function firstDayOfMonth(month: string): string
{
  return `${month}-01`;
}

export function lastDayOfMonth(month: string): string
{
  const [year, number] = month.split("-").map(Number);
  if (year === undefined || number === undefined) throw new Error(`Not a month: ${month}`);
  return format(year, number, daysInMonth(year, number));
}

export function dayOf(date: string): number
{
  return parts(date).day;
}

/** The days from the first date to the second; negative when the second is earlier. */
export function daysBetween(first: string, second: string): number
{
  const one = parts(first);
  const two = parts(second);
  return Math.round(
    (Date.UTC(two.year, two.month - 1, two.day) - Date.UTC(one.year, one.month - 1, one.day)) / 86_400_000,
  );
}
