import type {
  FinishedRequest,
  GivenRequest,
  IBrowserLine,
  MachineUse,
  PlaceKind,
  PlaceOwner,
  UsagePeriod,
} from "../domain/repositories/i-browser-line.ts";
import type { Lane, Release } from "../domain/services/lane.ts";

/** A place that was given, and the pod that has it. */
export interface GivenPlace
{
  readonly id: string;
  readonly pod: string;
}

/** What asks for a place. */
export interface PlaceAsk
{
  readonly kind: PlaceKind;
  readonly owner: PlaceOwner;
  /** The most places of this kind the tenant may have at once; the setting when whoever asks does not say. */
  readonly tenantMost?: number | undefined;
  /** The same, for the person it is for. */
  readonly personMost?: number | undefined;
  /** The most time in the line; with 0 it gets a place that is free now, or none. */
  readonly waitMs: number;
}

/** Who holds the sessions of this pod: told when one gets a place here, and when its place was taken away. */
export interface SessionHolder
{
  given(request: GivenRequest): void;
  lost(id: string): void;
}

export interface PlacesInLineDependencies
{
  readonly line: IBrowserLine;
  /** The address of this pod. */
  readonly pod: string;
  /** The places of this pod, of each kind. */
  readonly places: Readonly<Record<PlaceKind, Lane>>;
  readonly tenantMost: number;
  readonly personMost: number;
  readonly newId: () => string;
  /** The line could not be reached. */
  readonly failed: (error: unknown) => void;
}

interface Waiter
{
  readonly kind: PlaceKind;
  readonly answer: (place: GivenPlace | null) => void;
}

/** The most time that the line itself may take to say whether a place is free now. */
const lookMs = 1000;

const kinds: readonly PlaceKind[] = ["CONVERSATION", "SITE", "SESSION"];

/**
 * The places of this pod, given in the order of the line that every pod shares. A request waits until its turn, its own
 * time or whoever asked going away. When the line cannot be reached nobody gets a place.
 */
export class PlacesInLine
{
  private readonly waiting = new Map<string, Waiter>();
  private readonly held = new Map<string, Release>();
  private sessions: SessionHolder | null = null;
  private leaving = false;
  private serving: Promise<void> | null = null;
  private serveAgain = false;

  public constructor(private readonly dependencies: PlacesInLineDependencies)
  {}

  /** From now on this pod also takes sessions, its own and those that wait in other pods. */
  public takeSessions(holder: SessionHolder): void
  {
    this.sessions = holder;
  }

  /** The pod is stopping: it takes no more sessions, and those who wait here may still get a place in another pod. */
  public leave(): void
  {
    this.leaving = true;
  }

  /** How many requests wait or have a place because of this pod. */
  public get open(): number
  {
    return this.waiting.size + this.held.size;
  }

  public async ask(ask: PlaceAsk, signal: AbortSignal): Promise<GivenPlace | null>
  {
    if (signal.aborted) return null;
    const { line, pod, newId, tenantMost, personMost, failed } = this.dependencies;
    const id = newId();
    let answer: Waiter["answer"] = () => undefined;
    const answered = new Promise<GivenPlace | null>((resolve) =>
    {
      answer = resolve;
    });
    const giveUp = (): void =>
    {
      // Out of here at once: a place that comes from now on is nobody's, and is given back.
      this.waiting.delete(id);
      answer(null);
    };
    // The line gives nothing to a request whose time has passed, so one that does not wait still has the time of a look.
    const waitMs = ask.waitMs === 0 ? lookMs : ask.waitMs;
    this.waiting.set(id, { kind: ask.kind, answer });
    const timer = setTimeout(giveUp, waitMs);
    signal.addEventListener("abort", giveUp, { once: true });
    try
    {
      await line.enter({
        ...ask.owner,
        id,
        kind: ask.kind,
        tenantMost: ask.tenantMost ?? tenantMost,
        personMost: ask.personMost ?? personMost,
        waitMs,
        pod,
      });
      const served = this.serve();
      if (ask.waitMs === 0) void served.then(giveUp);
      const place = await answered;
      // Out of the line; when a place came at this very moment, whoever has it finds the request ended.
      if (place === null) await line.end(id);
      return place;
    }
    catch (error)
    {
      failed(error);
      return null;
    }
    finally
    {
      clearTimeout(timer);
      signal.removeEventListener("abort", giveUp);
      this.waiting.delete(id);
    }
  }

  /**
   * Gives the free places of this pod and answers those who wait in it. One at a time; a call meanwhile runs it again, and
   * ends when that is done.
   */
  public serve(): Promise<void>
  {
    this.serveAgain = true;
    this.serving ??= this.giveAll();
    return this.serving;
  }

  private async giveAll(): Promise<void>
  {
    try
    {
      while (this.takeServeAgain())
      {
        for (const kind of kinds) await this.giveFree(kind);
        await this.answerWaiting();
      }
    }
    catch (error)
    {
      this.dependencies.failed(error);
    }
    finally
    {
      this.serving = null;
    }
  }

  private takeServeAgain(): boolean
  {
    const again = this.serveAgain;
    this.serveAgain = false;
    return again;
  }

  private mayServe(kind: PlaceKind): boolean
  {
    if (kind === "SESSION") return this.sessions !== null && !this.leaving;
    // A page is opened by the pod that was asked for it, so without one waiting here there is nothing to look for.
    return [...this.waiting.values()].some((waiter) => waiter.kind === kind);
  }

  private async giveFree(kind: PlaceKind): Promise<void>
  {
    while (this.mayServe(kind))
    {
      const release = this.dependencies.places[kind].tryTake();
      if (release === null) return;
      let given: GivenRequest | null = null;
      try
      {
        given = await this.dependencies.line.giveNext(kind, this.dependencies.pod);
      }
      finally
      {
        if (given === null) release();
      }
      if (given === null) return;
      this.held.set(given.id, release);
      const waiter = this.waiting.get(given.id);
      this.waiting.delete(given.id);
      if (kind === "SESSION") this.sessions?.given(given);
      // Whoever asked for this page went away while its turn came.
      else if (waiter === undefined) await this.free(given.id);
      waiter?.answer({ id: given.id, pod: this.dependencies.pod });
    }
  }

  /** Answers the sessions asked for here that got a place in another pod, or ended without one. */
  private async answerWaiting(): Promise<void>
  {
    const ids = [...this.waiting].filter(([, waiter]) => waiter.kind === "SESSION").map(([id]) => id);
    if (ids.length === 0) return;
    for (const { id, pod } of await this.dependencies.line.outcomes(ids))
    {
      this.waiting.get(id)?.answer(pod === null ? null : { id, pod });
    }
  }

  /** Gives a place back and says how many seconds it was held; null when the line could not say. */
  public async free(id: string): Promise<number | null>
  {
    const release = this.held.get(id);
    if (release === undefined) return null;
    this.held.delete(id);
    release();
    try
    {
      return await this.dependencies.line.end(id);
    }
    catch (error)
    {
      // Without a sign of life the request ends by itself, at the last one.
      this.dependencies.failed(error);
      return null;
    }
    finally
    {
      void this.serve();
    }
  }

  public useOf(id: string, clientId: string): Promise<MachineUse | null>
  {
    return this.dependencies.line.useOf(id, clientId);
  }

  /** What had a place and ended in a period, for whoever counts the time of the machine. */
  public finished(period: UsagePeriod, limit: number): Promise<readonly FinishedRequest[]>
  {
    return this.dependencies.line.finished(period, limit);
  }

  /** Called on a timer: says what this pod still has, drops what was ended elsewhere, and ends what dead pods left. */
  public async keepAlive(): Promise<void>
  {
    try
    {
      const ids = [...this.waiting.keys(), ...this.held.keys()];
      if (ids.length > 0)
      {
        const open = new Set(await this.dependencies.line.keepAlive(ids));
        for (const id of ids)
        {
          if (!open.has(id) && this.held.has(id)) this.sessions?.lost(id);
        }
      }
      await this.dependencies.line.sweep();
    }
    catch (error)
    {
      this.dependencies.failed(error);
    }
  }
}
