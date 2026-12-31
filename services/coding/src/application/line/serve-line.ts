import type { WorkRequest } from "../../domain/entities/line/work-request.ts";
import type { ILineBell } from "../../domain/repositories/line/i-line-bell.ts";
import type { IWorkLine } from "../../domain/repositories/line/i-work-line.ts";

/** How often a computer says that it is alive. */
export const signOfLifeSeconds = 30;
/** Three signs missed in a row: the computer is taken as dead. */
export const silentSeconds = signOfLifeSeconds * 3;
/** How long a computer may take to start, with its image still to be brought to the server. */
export const startSeconds = 300;
/** How long a pod waits before it looks at the line again, in case a notice was lost. */
const pollMs = 2_000;

export interface ServeLineDependencies
{
  readonly line: Pick<IWorkLine, "endOverdue" | "takePlace">;
  readonly bell: ILineBell;
  readonly places: number;
  /** Starts the computer of a request that got a place. It is not waited for, and it handles its own failures. */
  readonly begin: (request: WorkRequest) => void;
  /** A request that ended with nobody to say so: it waited too long, or its computer died. */
  readonly overdue: (request: WorkRequest) => void;
  readonly logError: (message: string, error: unknown) => void;
}

/** Ends the overdue ones, and then gives a place to each one that may go in now. */
async function look(dependencies: ServeLineDependencies, stopped: () => boolean): Promise<void>
{
  const { begin, line, overdue, places } = dependencies;
  for (const request of await line.endOverdue(silentSeconds, startSeconds)) overdue(request);
  while (!stopped())
  {
    const next = await line.takePlace(places);
    if (next === null) return;
    begin(next);
  }
}

/** Gives the places to whoever is next, until it is stopped. Every pod runs one of these, over the same line. */
export async function serveLine(dependencies: ServeLineDependencies, signal: AbortSignal): Promise<void>
{
  while (!signal.aborted)
  {
    try
    {
      await look(dependencies, () => signal.aborted);
    }
    catch (error)
    {
      dependencies.logError("The line could not be looked at", error);
    }
    await dependencies.bell.wait(pollMs, signal);
  }
}
