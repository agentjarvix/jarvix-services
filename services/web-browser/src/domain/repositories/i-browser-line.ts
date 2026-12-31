/** What a place is for. Each kind has places of its own, so that one never takes the place of another. */
export type PlaceKind = "CONVERSATION" | "SITE" | "SESSION";

/** Who a place is for: the client that asks, and the platform and the tenant, a customer of it, that it asks for. */
export interface PlaceOwner
{
  readonly clientId: string;
  readonly platformId: string;
  readonly tenantId: string;
  /** The agent it is for; null for what is of the whole tenant, such as a site that all its agents learn from. The places and the turns are of the tenant, so it only says whose person `personId` is. */
  readonly agentId: string | null;
  /** The person it is for, by the opaque id of whoever asks; none for what is nobody's, such as the reading of a site. */
  readonly personId?: string | undefined;
}

/** A request that enters the line. */
export interface LineRequest extends PlaceOwner
{
  readonly id: string;
  readonly kind: PlaceKind;
  /** The most places of this kind that the tenant may have at once. */
  readonly tenantMost: number;
  /** The most places of this kind that the person may have at once, when it is for a person. */
  readonly personMost: number;
  /** How long it may wait for a place. */
  readonly waitMs: number;
  /** The pod that holds the call of whoever asked. */
  readonly pod: string;
}

/** A request whose turn came, with a place in the pod that asked for the next one. */
export interface GivenRequest
{
  readonly id: string;
  readonly clientId: string;
}

/** What became of a request that was waiting: the pod with its place, or null when it ended without one. */
export interface RequestOutcome
{
  readonly id: string;
  readonly pod: string | null;
}

/** How long a place was held; null while it still is. */
export interface MachineUse
{
  readonly machineSeconds: number | null;
}

/** A request that had a place and ended, and the tenant and the agent its time counts for. */
export interface FinishedRequest
{
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string | null;
  readonly endedAt: string;
  readonly machineSeconds: number;
}

/** The requests of a platform that ended in a time, from inclusive and to exclusive, after the last one already read. */
export interface UsagePeriod
{
  readonly platformId: string;
  readonly from: Date;
  readonly to: Date;
  readonly after?: string | undefined;
}

/**
 * The line that every pod shares. It holds only ids, times and kinds. The time is always the database's, so that pods
 * with different clocks agree.
 */
export interface IBrowserLine
{
  enter(request: LineRequest): Promise<void>;
  /**
   * Gives a free place of `pod` to the next request, or null when nobody may have it. The tenant served longest ago
   * goes first, and one at its most waits, as a person at theirs. A page stays in the pod that was asked for it; a session goes to any pod.
   */
  giveNext(kind: PlaceKind, pod: string): Promise<GivenRequest | null>;
  /** The requests of `ids` that are not waiting any more. */
  outcomes(ids: readonly string[]): Promise<readonly RequestOutcome[]>;
  /** Ends a request, waiting or with a place, and gives the seconds its place was held. Ending it again changes nothing. */
  end(id: string): Promise<number | null>;
  /** Says that this pod still has these requests, and gives the ones that are still open. */
  keepAlive(ids: readonly string[]): Promise<readonly string[]>;
  /** Ends what a dead pod left behind, at its last sign of life, and forgets what ended long ago. */
  sweep(): Promise<void>;
  /** The time of a request of this client, or null when there is no such request. */
  useOf(id: string, clientId: string): Promise<MachineUse | null>;
  /** What had a place and ended in a period, of every client, in the order it ended; at most `limit` of them. */
  finished(period: UsagePeriod, limit: number): Promise<readonly FinishedRequest[]>;
  /** Calls `changed` whenever a request enters, gets a place or ends, in any pod. */
  listen(changed: () => void): void;
  close(): Promise<void>;
}
