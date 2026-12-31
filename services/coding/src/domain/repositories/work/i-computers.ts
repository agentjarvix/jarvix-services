/** The computer of one piece of work. */
export interface ComputerToStart
{
  readonly workId: string;
  /** The only thing it has to call with: it is good for this work alone, and ends with it. */
  readonly token: string;
  /** After this it is stopped from outside, whatever it is doing. */
  readonly longestSeconds: number;
}

/** Starts and takes away the isolated computers. */
export interface IComputers
{
  /** Starting the one that is already there is not an error. */
  start(computer: ComputerToStart): Promise<void>;
  /** Takes it away at once. True when there is none any more, and false while it is still ending. */
  remove(workId: string): Promise<boolean>;
}
