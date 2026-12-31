import type { WorkLimits, WorkRequest, WorkRequestReference } from "../../entities/line/work-request.ts";

/** A request that enters the line. */
export interface WorkRequestToAdd extends WorkRequestReference
{
  readonly personId: string;
  readonly limits: WorkLimits;
  /** How long it may wait for a place before it ends without starting. */
  readonly longestWaitSeconds: number;
}

/** What a computer is told each time it says that it is alive: to go on, or to stop, because its time or its place is over. */
export type SignOfLifeAnswer = "GO_ON" | "STOP";

/** The line of the pieces of work that wait for a computer, shared by every pod. Every time is the database's. */
export interface IWorkLine
{
  /** Puts the request in the line and gives it as it is now. One that is already there is not changed. */
  add(request: WorkRequestToAdd): Promise<WorkRequest>;
  /** Null when the scope has no such request. */
  read(reference: WorkRequestReference): Promise<WorkRequest | null>;
  /**
   * Gives a place to the next request, or null when `places` are taken or nobody may go in. The tenants go in turns, none
   * goes above its most, and a person has one piece of work running at a time.
   */
  takePlace(places: number): Promise<WorkRequest | null>;
  /** The computer started: its time counts from now. False when the request has no place any more, or had started. */
  start(reference: WorkRequestReference): Promise<boolean>;
  /** The computer is alive. */
  signOfLife(reference: WorkRequestReference): Promise<SignOfLifeAnswer>;
  /** The computer ended, which frees its place. Gives the request as it is now, also when it had ended before. */
  end(reference: WorkRequestReference): Promise<WorkRequest | null>;
  /**
   * Ends the requests that waited too long, those with no sign of life for `silentSeconds` and those that did not start
   * in `startSeconds`, and gives them.
   */
  endOverdue(silentSeconds: number, startSeconds: number): Promise<readonly WorkRequest[]>;
}
