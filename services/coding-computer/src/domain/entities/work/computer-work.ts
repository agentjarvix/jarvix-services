/** What the computer finds when it starts. */
export interface ComputerWork
{
  readonly task: string;
  readonly inputs: readonly string[];
  /** The files that the person's computer already had. */
  readonly saved: readonly string[];
  /** The files of the specialist's conversation, to go on with. */
  readonly thread: readonly string[];
}

/** The files of a computer: what came with the work, what it gives back, what stays, and the specialist's conversation. */
export type ComputerFolder = "inputs" | "outputs" | "saved" | "thread";

export type WorkOutcome =
  | "DONE"
  | "TIME_LIMIT"
  | "MONEY_LIMIT"
  | "ACCOUNT_USED_UP"
  | "ACCOUNT_BUSY"
  | "FAILED";

/** How the work ended, and what the specialist said last. */
export interface ComputerEnd
{
  readonly outcome: WorkOutcome;
  readonly text: string;
}
