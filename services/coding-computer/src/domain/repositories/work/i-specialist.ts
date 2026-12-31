import type { ComputerEnd } from "../../entities/work/computer-work.ts";

/** Who does the work, on the files of a folder. */
export interface ISpecialist
{
  /** Works until it ends, reaches a limit or is stopped. `hasThread` says that there is a conversation to go on with. */
  work(task: string, hasThread: boolean, stop: AbortSignal): Promise<ComputerEnd>;
}
