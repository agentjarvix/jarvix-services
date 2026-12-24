/** The amounts people tell have at most two decimals; they are kept as whole cents. */
export function toCents(amount: number): number
{
  return Math.round(amount * 100);
}

export function fromCents(cents: number): number
{
  return cents / 100;
}

/** True when the amount has no more than two decimals. */
export function hasCentsPrecision(amount: number): boolean
{
  return Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6;
}
