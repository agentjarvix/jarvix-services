import { randomUUID } from "node:crypto";
import { PlacesInLine } from "../src/application/places-in-line.ts";
import type {
  FinishedRequest,
  GivenRequest,
  IBrowserLine,
  LineRequest,
  MachineUse,
  PlaceKind,
  PlaceOwner,
  RequestOutcome,
  UsagePeriod,
} from "../src/domain/repositories/i-browser-line.ts";
import { Lane } from "../src/domain/services/lane.ts";

interface MemoryRequest
{
  readonly request: LineRequest;
  state: "WAITING" | "RUNNING" | "DONE";
  pod: string | null;
}

/** The line in memory, for tests that need no database: first come, first served, below the tenant's most. */
export class MemoryBrowserLine implements IBrowserLine
{
  public readonly requests: MemoryRequest[] = [];
  /** What the line says of each place that ended. */
  public seconds = 7;
  /** Set to make every call fail, as when the database is away. */
  public down = false;
  private readonly listeners: (() => void)[] = [];

  private find(id: string): MemoryRequest | undefined
  {
    if (this.down) throw new Error("The database is away");
    return this.requests.find((entry) => entry.request.id === id);
  }

  private changed(): void
  {
    for (const listener of this.listeners) listener();
  }

  private running(request: LineRequest): number
  {
    return this.requests.filter((entry) =>
      entry.state === "RUNNING" && entry.request.kind === request.kind
      && entry.request.tenantId === request.tenantId
    ).length;
  }

  public enter(request: LineRequest): Promise<void>
  {
    if (this.down) return Promise.reject(new Error("The database is away"));
    this.requests.push({ request, state: "WAITING", pod: null });
    this.changed();
    return Promise.resolve();
  }

  public giveNext(kind: PlaceKind, pod: string): Promise<GivenRequest | null>
  {
    if (this.down) return Promise.reject(new Error("The database is away"));
    const next = this.requests.find(({ request, state }) =>
      state === "WAITING" && request.kind === kind && (kind === "SESSION" || request.pod === pod)
      && this.running(request) < request.tenantMost
      // As in the database, a request without time is given nothing.
      && request.waitMs > 0
    );
    if (next === undefined) return Promise.resolve(null);
    next.state = "RUNNING";
    next.pod = pod;
    this.changed();
    return Promise.resolve({ id: next.request.id, clientId: next.request.clientId });
  }

  public outcomes(ids: readonly string[]): Promise<readonly RequestOutcome[]>
  {
    return Promise.resolve(
      this.requests
        .filter(({ request, state }) => ids.includes(request.id) && state !== "WAITING")
        .map(({ request, state, pod }) => ({ id: request.id, pod: state === "RUNNING" ? pod : null })),
    );
  }

  public async end(id: string): Promise<number | null>
  {
    const entry = await Promise.resolve().then(() => this.find(id));
    if (entry === undefined) return null;
    entry.state = "DONE";
    this.changed();
    return entry.pod === null ? 0 : this.seconds;
  }

  public keepAlive(ids: readonly string[]): Promise<readonly string[]>
  {
    return Promise.resolve(ids.filter((id) => this.find(id)?.state !== "DONE"));
  }

  public sweep(): Promise<void>
  {
    return Promise.resolve();
  }

  public useOf(id: string, clientId: string): Promise<MachineUse | null>
  {
    const entry = this.find(id);
    if (entry?.request.clientId !== clientId) return Promise.resolve(null);
    return Promise.resolve({ machineSeconds: entry.state === "DONE" ? this.seconds : null });
  }

  public finished(period: UsagePeriod, limit: number): Promise<readonly FinishedRequest[]>
  {
    const ended = this.requests.filter(({ request, state, pod }) =>
      state === "DONE" && pod !== null && request.platformId === period.platformId
    );
    const start = ended.findIndex(({ request }) => request.id === period.after) + 1;
    return Promise.resolve(
      ended.slice(start, start + limit).map(({ request }) => ({
        id: request.id,
        tenantId: request.tenantId,
        agentId: request.agentId,
        endedAt: period.from.toISOString(),
        machineSeconds: this.seconds,
      })),
    );
  }

  public listen(changed: () => void): void
  {
    this.listeners.push(changed);
  }

  public close(): Promise<void>
  {
    return Promise.resolve();
  }
}

/** How many places a pod of a test has, and what else it changes. */
export interface PodSettings
{
  readonly conversation?: number;
  readonly site?: number;
  readonly session?: number;
  readonly tenantMost?: number;
  readonly pod?: string;
  readonly newId?: () => string;
  readonly failures?: unknown[];
}

/** The places of one pod on a line, looking whenever the line changes. */
export function podOf(line: MemoryBrowserLine, settings: PodSettings = {}): PlacesInLine
{
  const places = new PlacesInLine({
    line,
    pod: settings.pod ?? "10.0.0.7:3000",
    places: {
      CONVERSATION: new Lane(settings.conversation ?? 3),
      SITE: new Lane(settings.site ?? 1),
      SESSION: new Lane(settings.session ?? 2),
    },
    tenantMost: settings.tenantMost ?? 10,
    personMost: 1,
    newId: settings.newId ?? randomUUID,
    failed: (error) => settings.failures?.push(error),
  });
  line.listen(() => void places.serve());
  return places;
}

/** Someone who asks, for a tenant. */
export function ownerOf(clientId: string, tenantId = "tenant-a"): PlaceOwner
{
  return { clientId, platformId: "app", tenantId, agentId: "agent-1" };
}
