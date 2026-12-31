import {
  type IBrowserSession,
  type ISessionEngine,
  MayHaveBeenSentError,
  NotSentError,
  type NotSentReason,
  type PageText,
  type SessionAction,
  SessionFailure,
  type SessionFailureCode,
  type SiteStart,
} from "../domain/browser-session.ts";
import type { GivenRequest, MachineUse, PlaceOwner } from "../domain/repositories/i-browser-line.ts";
import type { FormBox, FormDescriptor, FormDetails } from "../domain/services/form-descriptor.ts";
import type { PlacesInLine, SessionHolder } from "./places-in-line.ts";

/** Every code a call about a session can be refused with. */
export type SessionRefusalCode =
  | SessionFailureCode
  | "BUSY"
  | "LEAVING"
  | "UNKNOWN_SESSION"
  | "SESSION_BUSY"
  | "INVALID_REQUEST"
  /** The session opened as many pages as one may. */
  | "PAGE_LIMIT"
  | "NOT_SENT"
  | "MAY_HAVE_BEEN_SENT";

/** A call that did nothing, or did not finish, and why. A form that was not sent says its reason. */
export interface SessionRefused
{
  readonly status: "REFUSED";
  readonly code: SessionRefusalCode;
  readonly reason?: NotSentReason;
  /** How long the place was held, when the session ended with this call. */
  readonly machineSeconds?: number;
}

/** A place for a session: its id and the address of the pod that holds it, where the sign-in and the actions go. */
export interface SessionOpened
{
  readonly status: "OPENED";
  readonly sessionId: string;
  readonly pod: string;
}

/** A session in its site, signed in when the site has a sign-in, with its first page. */
export interface SessionSignedIn
{
  readonly status: "SIGNED_IN";
  readonly page: string;
}

/** An action that was done: the page after it, and whether it sent a form. */
export interface SessionActed
{
  readonly status: "DONE";
  readonly page: string;
  readonly sent: boolean;
  readonly httpStatus?: number;
  readonly content?: PageText;
  readonly form?: FormDescriptor;
  readonly details?: FormDetails;
}

/** The most sessions at once that whoever asks gives the tenant and the person; the settings when it says none. */
export interface SessionMosts
{
  readonly tenantMost?: number | undefined;
  readonly personMost?: number | undefined;
}

export interface SessionSettings
{
  readonly totalMs: number;
  readonly idleMs: number;
  /** The longest one action or the sign-in may take. */
  readonly actionMs: number;
  /** The most pages one session opens, the first one included. */
  readonly maxPages: number;
  /** The longest a session may wait in the line for a place. */
  readonly waitMs: number;
}

/** One line for each session event, without the site's address, the credentials or a page. */
export interface SessionLogLine
{
  readonly caller: string;
  readonly event: "OPENED" | "SIGNED_IN" | "ACTION" | "CLOSED" | "EXPIRED";
  readonly outcome: string;
  /** How long the call took; for OPENED, the time in the line. */
  readonly milliseconds: number;
  /** For an end, how long the place was held, by the clock of the database. */
  readonly machineSeconds?: number;
}

export interface BrowserSessionDependencies
{
  readonly engine: ISessionEngine;
  readonly places: PlacesInLine;
  readonly settings: SessionSettings;
  readonly log: (line: SessionLogLine) => void;
  readonly now: () => number;
  /** Whether a site may be opened: the rule of public addresses, with a test's one exception. */
  readonly isSiteAllowed: (address: string) => boolean;
}

interface Held
{
  readonly id: string;
  readonly caller: string;
  readonly startedAt: number;
  readonly working: AbortController;
  /** The browser, from the sign-in on: a place that nobody used never starts one. */
  session: IBrowserSession | null;
  secrets: readonly string[];
  signedIn: boolean;
  pages: number;
  /** Its end, once it began: the seconds its place was held. */
  ending: Promise<number | null> | null;
  idleSince: number;
  acting: boolean;
}

const hidden = "[hidden]";

/** The actions that open a page, which a session does only so many times. */
const opensPage: ReadonlySet<SessionAction["action"]> = new Set(["open", "follow", "back", "search"]);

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

/** A text as HTML writes it. */
function asMarkup(text: string): string
{
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** A box that holds a secret of the sign-in comes with no value, so that the secret is neither shown nor sent changed. */
function boxWithoutSecrets(box: FormBox, secrets: readonly string[]): FormBox
{
  const { value, ...rest } = box;
  const label = withoutSecrets(box.label, secrets);
  if (value === undefined) return { ...rest, label };
  return withoutSecrets(value, secrets) === value
    ? { ...rest, label, value }
    : { ...rest, label, kind: "OTHER" };
}

/** What a refusal that ended the session adds: how long its place was held, when the line could say. */
interface HeldTime
{
  readonly machineSeconds?: number;
}

function heldTime(machineSeconds: number | null): HeldTime
{
  return machineSeconds === null ? {} : { machineSeconds };
}

/**
 * The sessions this pod holds, each in a place of its own apart from the public pages. Whoever asks waits in the line
 * that every pod shares, and signs in only once there is a place, in the pod that has it. A session lives only in that
 * pod and ends at its total time, when it has been idle too long, when it is closed, or when the pod stops. A pod that
 * is leaving takes no new session and lets the ones it holds finish.
 */
export class BrowserSessions implements SessionHolder
{
  private readonly held = new Map<string, Held>();
  private leaving = false;

  public constructor(private readonly dependencies: BrowserSessionDependencies)
  {
    dependencies.places.takeSessions(this);
  }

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
    this.dependencies.places.leave();
  }

  /** The line gave this pod a session, asked for here or in another pod. Its time counts from now. */
  public given(request: GivenRequest): void
  {
    const now = this.dependencies.now();
    this.held.set(request.id, {
      id: request.id,
      caller: request.clientId,
      session: null,
      secrets: [],
      startedAt: now,
      working: new AbortController(),
      idleSince: now,
      acting: false,
      signedIn: false,
      pages: 0,
      ending: null,
    });
  }

  /** The line ended this session: nobody waits for it any more, or this pod was taken for dead. */
  public lost(id: string): void
  {
    const entry = this.held.get(id);
    if (entry !== undefined) void this.end(entry, "CLOSED");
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

  /** Waits in the line for a place. Nothing of the site is said yet: the sign-in comes after, in the pod of the place. */
  public async open(
    owner: PlaceOwner,
    mosts: SessionMosts,
    signal: AbortSignal,
  ): Promise<SessionOpened | SessionRefused>
  {
    const started = this.dependencies.now();
    if (this.leaving)
    {
      this.line(owner.clientId, "OPENED", "LEAVING", started);
      return { status: "REFUSED", code: "LEAVING" };
    }
    const place = await this.dependencies.places.ask({
      kind: "SESSION",
      owner,
      tenantMost: mosts.tenantMost,
      personMost: mosts.personMost,
      waitMs: this.dependencies.settings.waitMs,
    }, signal);
    this.line(owner.clientId, "OPENED", place === null ? "BUSY" : "OPENED", started);
    return place === null
      ? { status: "REFUSED", code: "BUSY" }
      : { status: "OPENED", sessionId: place.id, pod: place.pod };
  }

  /** Goes to the site and signs in, once: a sign-in that fails ends the session, so a wrong password is never tried again in it. */
  public async signIn(
    caller: string,
    id: string,
    site: SiteStart,
    signal: AbortSignal,
  ): Promise<SessionSignedIn | SessionRefused>
  {
    const started = this.dependencies.now();
    const entry = this.held.get(id);
    if (entry === undefined || entry.caller !== caller)
    {
      return { status: "REFUSED", code: "UNKNOWN_SESSION" };
    }
    if (entry.acting) return { status: "REFUSED", code: "SESSION_BUSY" };
    if (entry.signedIn) return { status: "REFUSED", code: "INVALID_REQUEST" };
    entry.acting = true;
    entry.pages = 1;
    entry.secrets = [site.signIn?.password ?? "", site.signIn?.code ?? ""];
    const stop = (): void => entry.working.abort();
    signal.addEventListener("abort", stop, { once: true });
    try
    {
      if (!this.dependencies.isSiteAllowed(site.siteUrl))
      {
        throw new SessionFailure("OFF_SITE", "The address is not public");
      }
      const session = await this.dependencies.engine.start();
      entry.session = session;
      // Ended while the browser started: what ended it had no browser to close.
      if (entry.ending !== null)
      {
        await session.close();
        throw new SessionFailure("SITE_ERROR", "The session ended");
      }
      const page = await this.within(
        session.start(site, entry.working.signal),
        entry.working,
        this.dependencies.settings.actionMs,
        () => new SessionFailure("SITE_ERROR", "The site took too long"),
      );
      if (entry.working.signal.aborted) throw new SessionFailure("SITE_ERROR", "The session ended");
      entry.signedIn = true;
      this.line(caller, "SIGNED_IN", "SIGNED_IN", started);
      return { status: "SIGNED_IN", page: withoutSecrets(page, entry.secrets) };
    }
    catch (error)
    {
      // No session is kept for a sign-in that did not finish: its process and folder go now.
      const machineSeconds = await this.end(entry, "CLOSED");
      const code: SessionFailureCode = error instanceof SessionFailure ? error.code : "SITE_ERROR";
      this.line(caller, "SIGNED_IN", code, started);
      return { status: "REFUSED", code, ...heldTime(machineSeconds) };
    }
    finally
    {
      signal.removeEventListener("abort", stop);
      entry.acting = false;
      entry.idleSince = this.dependencies.now();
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
    const { session } = entry;
    if (session === null || !entry.signedIn) return { status: "REFUSED", code: "INVALID_REQUEST" };
    if (opensPage.has(action.action))
    {
      if (entry.pages >= this.dependencies.settings.maxPages)
      {
        this.line(caller, "ACTION", "PAGE_LIMIT", started);
        return { status: "REFUSED", code: "PAGE_LIMIT" };
      }
      entry.pages += 1;
    }
    entry.acting = true;
    const refused = async (code: SessionRefusalCode, reason?: NotSentReason): Promise<SessionRefused> =>
    {
      this.line(caller, "ACTION", code, started);
      // A call that ran out of time or was stopped leaves a browser in an unknown state: the session ends with it.
      const machineSeconds = entry.working.signal.aborted ? await this.end(entry, "CLOSED") : null;
      return {
        status: "REFUSED",
        code,
        ...(reason === undefined ? {} : { reason }),
        ...heldTime(machineSeconds),
      };
    };
    const stop = (): void => entry.working.abort();
    signal.addEventListener("abort", stop, { once: true });
    try
    {
      const result = await this.within(
        session.act(action, entry.working.signal),
        entry.working,
        this.dependencies.settings.actionMs,
        // A form that ran out of time may have been sent, and is never told as not sent.
        () =>
          action.action === "submit"
            ? new MayHaveBeenSentError()
            : new SessionFailure("SITE_ERROR", "The site took too long"),
      );
      this.line(caller, "ACTION", result.sent ? "SENT" : "DONE", started);
      const { content, details, form, httpStatus } = result;
      return {
        status: "DONE",
        page: withoutSecrets(result.page, entry.secrets),
        sent: result.sent,
        ...(httpStatus === undefined ? {} : { httpStatus }),
        ...(content === undefined ? {} : {
          content: {
            address: withoutSecrets(content.address, entry.secrets),
            html: withoutSecrets(content.html, [...entry.secrets, ...entry.secrets.map(asMarkup)]),
            text: withoutSecrets(content.text, entry.secrets),
          },
        }),
        ...(form === undefined ? {} : { form }),
        ...(details === undefined ? {} : {
          details: {
            ...details,
            boxes: details.boxes.map((box) => boxWithoutSecrets(box, entry.secrets)),
            targetAddress: withoutSecrets(details.targetAddress, entry.secrets),
          },
        }),
      };
    }
    catch (error)
    {
      if (error instanceof NotSentError) return await refused("NOT_SENT", error.reason);
      if (error instanceof MayHaveBeenSentError) return await refused("MAY_HAVE_BEEN_SENT");
      return await refused(error instanceof SessionFailure ? error.code : "SITE_ERROR");
    }
    finally
    {
      signal.removeEventListener("abort", stop);
      entry.acting = false;
      entry.idleSince = this.dependencies.now();
      if (entry.working.signal.aborted) await this.end(entry, "CLOSED");
    }
  }

  /** Ends the session and gives the time of its place; ending one that is gone gives the same time again. */
  public async close(caller: string, id: string): Promise<MachineUse | null>
  {
    const entry = this.held.get(id);
    if (entry !== undefined && entry.caller === caller)
    {
      return { machineSeconds: await this.end(entry, "CLOSED") };
    }
    const use = await this.useOf(caller, id);
    // One that is still open, in another pod, is not ended from here.
    return use?.machineSeconds === null ? null : use;
  }

  /** The time of a session of any pod, also one that died; its seconds are null while it is still open. */
  public useOf(caller: string, id: string): Promise<MachineUse | null>
  {
    return this.dependencies.places.useOf(id, caller);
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

  /** Ends a session once, whoever asks and however many times, and gives the seconds its place was held. */
  private end(entry: Held, event: "CLOSED" | "EXPIRED"): Promise<number | null>
  {
    entry.ending ??= this.endNow(entry, event);
    return entry.ending;
  }

  private async endNow(entry: Held, event: "CLOSED" | "EXPIRED"): Promise<number | null>
  {
    // Out of the table first, so no call finds a session whose process is going away.
    this.held.delete(entry.id);
    entry.working.abort();
    try
    {
      await entry.session?.close();
    }
    catch
    {
      // The process is killed by the engine whatever its answer; the place is given back below.
    }
    const machineSeconds = await this.dependencies.places.free(entry.id);
    this.dependencies.log({
      caller: entry.caller,
      event,
      outcome: event,
      milliseconds: this.dependencies.now() - entry.startedAt,
      ...heldTime(machineSeconds),
    });
    return machineSeconds;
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
