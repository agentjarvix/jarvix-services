import type { WorkRequestReference } from "../../entities/line/work-request.ts";
import type { WorkOutcome, WorkResult } from "../../entities/work/work-result.ts";

/** What the Runtime does for a piece of work that it gave, and only with the platform, the tenant and the agent that it gave. */
export interface IRuntimeWorks
{
  /** The token of the work, good for `limitSeconds`. Null when the work is not open any more. */
  token(work: WorkRequestReference, limitSeconds: number): Promise<string | null>;
  /** Gives the result back. It may be given again. False when the Runtime has no such work open, and never will. */
  giveResult(work: WorkRequestReference, outcome: WorkOutcome, result: WorkResult): Promise<boolean>;
}
