/**
 * How a piece of work ended, as its platform is told. At the limits it stopped before the end, and what it managed to do
 * is given back. `ACCOUNT_BUSY` is the share of the account that others may use, seen at the first answer of the model;
 * `ACCOUNT_USED_UP` is the whole account. `WAITED_TOO_LONG` never got a place, and `COULD_NOT_START` got one.
 */
export type WorkOutcome =
  | "DONE"
  | "TIME_LIMIT"
  | "MONEY_LIMIT"
  | "ACCOUNT_USED_UP"
  | "ACCOUNT_BUSY"
  | "WAITED_TOO_LONG"
  | "COULD_NOT_START"
  | "FAILED";

/** A file that the work made; its bytes stay in the storage until they are asked for. */
export interface WorkResultFile
{
  readonly name: string;
  readonly contentType: string;
  readonly bytes: number;
}

/** What the work gives back, in words and in files. */
export interface WorkResult
{
  readonly text: string;
  readonly files: readonly WorkResultFile[];
}
