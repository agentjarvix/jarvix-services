import {
  type IBrowserSession,
  type ISessionEngine,
  MayHaveBeenSentError,
  NotSentError,
  type NotSentReason,
  type SessionAction,
  SessionFailure,
  type SessionFailureCode,
  type SignInCredentials,
} from "../domain/browser-session.ts";
import type { Lane, Release } from "../domain/services/lane.ts";

/** Every code a call about a session can be refused with. */
export type SessionRefusalCode =
  | SessionFailureCode
  | "BUSY"
  | "LEAVING"
  | "UNKNOWN_SESSION"
  | "SESSION_BUSY"
  | "INVALID_REQUEST"
  | "NOT_SENT"
  | "MAY_HAVE_BEEN_SENT";

/** A call that did nothing, or did not finish, and why. A form that was not sent says its reason. */
export interface SessionRefused
{
  readonly status: "REFUSED";
  readonly code: SessionRefusalCode;
  readonly reason?: NotSentReason;
}

/** A session that opened: its id, the address of the pod that holds it, and its first page. */
export interface SessionOpened
{
  readonly status: "OPENED";
  readonly sessionId: string;
  readonly pod: string;
  readonly page: string;
}

/** An action that was done: the page after it, and whether it sent a form. */
export interface SessionActed
{
  readonly status: "DONE";
  readonly page: string;
  readonly sent: boolean;
}

export interface SessionSettings
{
  /** The address of this pod, as the Runtime reaches it: IP and port. */
  readonly pod: string;
  readonly totalMs: number;
  readonly idleMs: number;
  /** The longest one action or the sign-in may take. */
  readonly actionMs: number;
}

/** One line for each session event, without the site's address, the credentials or a page. */
export interface SessionLogLine
{
  readonly caller: string;
  readonly event: "OPENED" | "ACTION" | "CLOSED" | "EXPIRED";
  readonly outcome: string;
  readonly milliseconds: number;
}

export interface BrowserSessionDependencies
{
  readonly engine: ISessionEngine;
  readonly places: Lane;
  readonly settings: SessionSettings;
  readonly log: (line: SessionLogLine) => void;
  readonly now: () => number;
  readonly newId: () => string;
  /** Whether a site may be opened: the rule of public addresses, with a test's one exception. */
  readonly isSiteAllowed: (address: string) => boolean;
}

interface Held
{
  readonly id: string;
  readonly caller: string;
  readonly session: IBrowserSession;
  readonly release: Release;
  readonly secrets: readonly string[];
  readonly startedAt: number;
  readonly working: AbortController;
  idleSince: number;
  acting: boolean;
}

const hidden = "[hidden]";

/** Cuts every exact occurrence of a secret out of a text. */
export function withoutSecrets(text: string, secrets: readonly string[]): string
{
  let result = text;
  for (const secret of secrets)
  {
    if (secret !== "") result = result.split(secret).join(hidden);
  }
  return result;
}

/**
 * The sessions this pod holds, each in a place of its own apart from the public pages. A session lives only in the pod that
 * opened it and ends at its total time, when it has been idle too long, when it is closed, or when the pod stops. A pod
 * that is leaving takes no new session and lets the ones it holds finish.
 */
export class BrowserSessions
{
  private readonly held = new Map<string, Held>();
  private leaving = false;

  public constructor(private readonly dependencies: BrowserSessionDependencies)
  {}

  public get isLeaving(): boolean
  {
    return this.leaving;
  }

  public get count(): number
  {
    return this.held.size;
  }

  /** From now on no new session is taken; the ones that are open go on. */
  public leave(): void
  {
    this.leaving = true;
  }

  private line(caller: string, event: SessionLogLine["event"], outcome: string, since: number): void
  {
    this.dependencies.log({
      caller,
      event,
      outcome,
      milliseconds: this.dependencies.now() - since,
    });
  }

  public async open(
    caller: string,
    credentials: SignInCredentials,
    signal: AbortSignal,
  ): Promise<SessionOpened | SessionRefused>
  {
    const started = this.dependencies.now();
    if (this.leaving)
    {
      this.line(caller, "OPENED", "LEAVING", started);
      return { status: "REFUSED", code: "LEAVING" };
    }
    if (!this.dependencies.isSiteAllowed(credentials.siteUrl))
    {
      this.line(caller, "OPENED", "OFF_SITE", started);
      return { status: "REFUSED", code: "OFF_SITE" };
    }
    const release = this.dependencies.places.tryTake();
    if (release === null)
    {
      this.line(caller, "OPENED", "BUSY", started);
      return { status: "REFUSED", code: "BUSY" };
    }
    const secrets = [credentials.password, credentials.code ?? ""];
    const working = new AbortController();
    const stop = (): void => working.abort();
    signal.addEventListener("abort", stop, { once: true });
    let session: IBrowserSession | null = null;
    try
    {
      session = await this.dependencies.engine.start();
      const page = await this.within(
        session.signIn(credentials, working.signal),
        working,
        this.dependencies.settings.actionMs,
        () => new SessionFailure("SITE_ERROR", "The site took too long"),
      );
      const id = this.dependencies.newId();
      this.held.set(id, {
        id,
        caller,
        session,
        release,
        secrets,
        startedAt: started,
        working: new AbortController(),
        idleSince: this.dependencies.now(),
        acting: false,
      });
      this.line(caller, "OPENED", "OPENED", started);
      return {
        status: "OPENED",
        sessionId: id,
        pod: this.dependencies.settings.pod,
        page: withoutSecrets(page, secrets),
      };
    }
    catch (error)
    {
      // No session is kept for a sign-in that did not finish: its process and folder go now.
      await session?.close().catch(() => undefined);
      release();
      const code: SessionFailureCode = error instanceof SessionFailure ? error.code : "SITE_ERROR";
      this.line(caller, "OPENED", code, started);
      return { status: "REFUSED", code };
    }
    finally
    {
      signal.removeEventListener("abort", stop);
    }
  }

  public async act(
    caller: string,
    id: string,
    action: SessionAction,
    signal: AbortSignal,
  ): Promise<SessionActed | SessionRefused>
  {
    const started = this.dependencies.now();
    const entry = this.held.get(id);
    if (entry === undefined || entry.caller !== caller)
    {
      return { status: "REFUSED", code: "UNKNOWN_SESSION" };
    }
    if (entry.acting) return { status: "REFUSED", code: "SESSION_BUSY" };
    entry.acting = true;
    const stop = (): void => entry.working.abort();
    signal.addEventListener("abort", stop, { once: true });
    try
    {
      const result = await this.within(
        entry.session.act(action, entry.working.signal),
        entry.working,
        this.dependencies.settings.actionMs,
        // A form that ran out of time may have been sent, and is never told as not sent.
        () =>
          action.action === "submit"
            ? new MayHaveBeenSentError()
            : new SessionFailure("SITE_ERROR", "The site took too long"),
      );
      this.line(caller, "ACTION", result.sent ? "SENT" : "DONE", started);
      return { status: "DONE", page: withoutSecrets(result.page, entry.secrets), sent: result.sent };
    }
    catch (error)
    {
      if (error instanceof NotSentError)
      {
        this.line(caller, "ACTION", "NOT_SENT", started);
        return { status: "REFUSED", code: "NOT_SENT", reason: error.reason };
      }
      if (error instanceof MayHaveBeenSentError)
      {
        this.line(caller, "ACTION", "MAY_HAVE_BEEN_SENT", started);
        return { status: "REFUSED", code: "MAY_HAVE_BEEN_SENT" };
      }
      const code: SessionFailureCode = error instanceof SessionFailure ? error.code : "SITE_ERROR";
      this.line(caller, "ACTION", code, started);
      return { status: "REFUSED", code };
    }
    finally
    {
      signal.removeEventListener("abort", stop);
      entry.acting = false;
      entry.idleSince = this.dependencies.now();
      // A call that ran out of time or was stopped leaves a browser in an unknown state: the session ends with it.
      if (entry.working.signal.aborted) await this.end(entry, "CLOSED");
    }
  }

  /** Ends the session; nothing is wrong when it is already gone or belongs to another caller. */
  public async close(caller: string, id: string): Promise<void>
  {
    const entry = this.held.get(id);
    if (entry === undefined || entry.caller !== caller) return;
    await this.end(entry, "CLOSED");
  }

  /** Ends the sessions that passed their total time or were idle too long. Called on a timer. */
  public async sweep(): Promise<void>
  {
    const now = this.dependencies.now();
    const { totalMs, idleMs } = this.dependencies.settings;
    const expired = [...this.held.values()].filter((entry) =>
      now - entry.startedAt >= totalMs || (!entry.acting && now - entry.idleSince >= idleMs)
    );
    await Promise.all(expired.map((entry) => this.end(entry, "EXPIRED")));
  }

  /** Ends every session at once: the pod is stopping. */
  public async closeAll(): Promise<void>
  {
    await Promise.all([...this.held.values()].map((entry) => this.end(entry, "CLOSED")));
  }

  private async end(entry: Held, event: "CLOSED" | "EXPIRED"): Promise<void>
  {
    // Out of the table first, so no call finds a session whose process is going away.
    if (!this.held.delete(entry.id)) return;
    entry.working.abort();
    try
    {
      await entry.session.close();
    }
    catch
    {
      // The process is killed by the engine whatever its answer; the place is given back below.
    }
    entry.release();
    this.line(entry.caller, event, event, entry.startedAt);
  }

  /** The work of a call, or an end of it when its time is over or the call was stopped: the browser is told to stop too. */
  private within<Result>(
    work: Promise<Result>,
    controller: AbortController,
    milliseconds: number,
    late: () => Error,
  ): Promise<Result>
  {
    return new Promise<Result>((resolve, reject) =>
    {
      const timer = setTimeout(() =>
      {
        controller.abort();
        reject(late());
      }, milliseconds);
      work.then(
        (value) =>
        {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) =>
        {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error("The session failed"));
        },
      );
    });
  }
}
