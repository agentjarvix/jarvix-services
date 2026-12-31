import type {
  WorkLimits,
  WorkRequest,
  WorkRequestReference,
  WorkScope,
} from "../../entities/line/work-request.ts";
import type { WorkOutcome } from "../../entities/work/work-result.ts";

/** A request that enters the line. */
export interface WorkRequestToAdd extends WorkRequestReference
{
  readonly personId: string;
  readonly limits: WorkLimits;
  /** How long it may wait for a place before it ends without starting. */
  readonly longestWaitSeconds: number;
}

/** The machine time of one request whose computer ran. */
export interface WorkUsage
{
  readonly requestId: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly machineSeconds: number;
  /** ISO 8601, in UTC, with every digit that the database keeps. */
  readonly finishedAt: string;
}

/** Which usage to give: what ended from `from` and before `to`, after the last one that was given. */
export interface WorkUsageQuery
{
  readonly platformId: string;
  readonly from: string;
  readonly to: string;
  readonly after?: Pick<WorkUsage, "finishedAt" | "requestId">;
  readonly most: number;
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
  /** Keeps whose computer calls with the token of this hash. False when the request has no place any more. */
  expectToken(reference: WorkRequestReference, tokenHash: string): Promise<boolean>;
  /** The running request whose computer has the token of this hash. */
  byToken(tokenHash: string): Promise<WorkRequest | null>;
  /** The computer ended, which frees its place. Gives the request as it is now, also when it had ended before. */
  end(reference: WorkRequestReference, outcome: WorkOutcome): Promise<WorkRequest | null>;
  /**
   * Ends the requests that waited too long, those with no sign of life for `silentSeconds` and those that did not start
   * in `startSeconds`, and gives them.
   */
  endOverdue(silentSeconds: number, startSeconds: number): Promise<readonly WorkRequest[]>;
  /**
   * Takes up to `most` of the ended requests whose computer is still to be taken away or whose result is still to be
   * given. Each one comes back later, until `settled` says that both are done.
   */
  takeUnsettled(most: number): Promise<readonly WorkRequest[]>;
  settled(reference: WorkRequestReference): Promise<void>;
  /** Ends everything that a person has in the line or running, and gives the ids of what is not settled. */
  endPerson(scope: WorkScope, personId: string): Promise<readonly string[]>;
  /** Takes the person out of every request of theirs, all of which have ended. The times stay. */
  forgetPerson(scope: WorkScope, personId: string): Promise<void>;
  /** Ends everything that an agent has in the line or running, and gives the ids of what is not settled. */
  endAgent(scope: WorkScope): Promise<readonly string[]>;
  /** Deletes every request of an agent that has ended, with its times. False when one that has not ended is left. */
  forgetAgent(scope: WorkScope): Promise<boolean>;
  /** In the order in which they ended. */
  usage(query: WorkUsageQuery): Promise<readonly WorkUsage[]>;
}
