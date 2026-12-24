/** What an operation answers when it works. */
export interface Done<Value>
{
  readonly ok: true;
  readonly value: Value;
}

/** Why an operation was refused, in words for the model to tell the person. */
export interface Refusal
{
  readonly ok: false;
  readonly refused: string;
}

export type Outcome<Value> = Done<Value> | Refusal;

export function done<Value>(value: Value): Done<Value>
{
  return { ok: true, value };
}

export function refuse(refused: string): Refusal
{
  return { ok: false, refused };
}
