import type { WorkOutcome } from "../work/work-result.ts";

/** Whom a piece of work belongs to, by the platform's own ids. Two tenants may give their agents the same id. */
export interface WorkScope
{
  readonly platformId: string;
  readonly tenantId: string;
  readonly agentId: string;
}

/** One request in a scope. Its id is a UUID chosen by whoever asks, so that asking again counts once. */
export interface WorkRequestReference
{
  readonly scope: WorkScope;
  readonly id: string;
}

/** What one piece of work may use, and when its tenant is at its most. */
export interface WorkLimits
{
  /** How many the tenant may have running at once, over all of its agents. */
  readonly tenantMost: number;
  /** Counted from when the computer starts, and not from entering the line. */
  readonly timeLimitSeconds: number;
}

export type WorkRequestState = "WAITING" | "RUNNING" | "DONE";

/** ENDED by whoever ran it; LOST when its computer gave no more signs of life; WAITED_TOO_LONG when it never started. */
export type WorkEndReason = "ENDED" | "LOST" | "WAITED_TOO_LONG";

/** One piece of work, from entering the line until its computer ends. */
export interface WorkRequest extends WorkRequestReference
{
  /** Null once the person was erased, which leaves only the times. */
  readonly personId: string | null;
  readonly state: WorkRequestState;
  readonly limits: WorkLimits;
  /** Null until it is DONE. */
  readonly endReason: WorkEndReason | null;
  /** What its platform is told; null until it is DONE. */
  readonly outcome: WorkOutcome | null;
  /** How long its computer ran, rounded up; null until it is DONE, and 0 when it never started. */
  readonly machineSeconds: number | null;
}
