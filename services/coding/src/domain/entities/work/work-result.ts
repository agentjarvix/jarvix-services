/**
 * How a piece of work ended, as its application is told. At the three limits it stopped before the end, and what it
 * managed to do is given back.
 */
export type WorkOutcome =
  | "DONE"
  | "TIME_LIMIT"
  | "MONEY_LIMIT"
  | "ACCOUNT_USED_UP"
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
