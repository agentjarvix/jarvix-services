import { describe, expect, it, vi } from "vitest";
import {
  BrowserSessions,
  type SessionLogLine,
  type SessionRefused,
  type SessionSignedIn,
  withoutSecrets,
} from "../src/application/browser-sessions.ts";
import {
  type ActionResult,
  type IBrowserSession,
  type ISessionEngine,
  MayHaveBeenSentError,
  NotSentError,
  type SessionAction,
  SessionFailure,
  type SiteStart,
} from "../src/domain/browser-session.ts";
import { isOpenableAddress } from "../src/domain/services/request-address.ts";
import { MemoryBrowserLine, ownerOf, podOf } from "./memory-browser-line.ts";

/** A browser that does what the test sets. */
class FakeSession implements IBrowserSession
{
  public closed = 0;
  public signIn_: (site: SiteStart) => Promise<string> = ({ signIn }) =>
    Promise.resolve(
      `Welcome ${signIn?.username ?? "visitor"}, your password ${signIn?.password ?? ""} is hidden`,
    );
  public act_: (action: SessionAction) => Promise<ActionResult> = () =>
    Promise.resolve({ page: "page", sent: false });

  public start(site: SiteStart): Promise<string>
  {
    return this.signIn_(site);
  }

  public act(action: SessionAction): Promise<ActionResult>
  {
    return this.act_(action);
  }

  public close(): Promise<void>
  {
    this.closed += 1;
    return Promise.resolve();
  }
}

class FakeEngine implements ISessionEngine
{
  public readonly started: FakeSession[] = [];
  public prepare: (session: FakeSession) => void = () => undefined;

  public start(): Promise<IBrowserSession>
  {
    const session = new FakeSession();
    this.prepare(session);
    this.started.push(session);
    return Promise.resolve(session);
  }
}

interface SetupSettings
{
  readonly actionMs?: number;
  readonly waitMs?: number;
  readonly maxPages?: number;
}

function setup(places = 2, settings: SetupSettings = {})
{
  let moment = 1_000_000;
  let counter = 0;
  const engine = new FakeEngine();
  const lines: SessionLogLine[] = [];
  const line = new MemoryBrowserLine();
  const inLine = podOf(line, { session: places, newId: () => `session-${String(++counter)}` });
  const sessions = new BrowserSessions({
    engine,
    places: inLine,
    settings: {
      totalMs: 300_000,
      idleMs: 60_000,
      actionMs: settings.actionMs ?? 5000,
      waitMs: settings.waitMs ?? 20,
      maxPages: settings.maxPages ?? 50,
    },
    log: (line) => lines.push(line),
    now: () => moment,
    isSiteAllowed: isOpenableAddress,
  });
  return {
    engine,
    line,
    inLine,
    lines,
    sessions,
    advance: (milliseconds: number): void =>
    {
      moment += milliseconds;
    },
  };
}

const never = new AbortController().signal;
const person: SiteStart = {
  siteUrl: "https://system.example.com/login",
  signIn: { username: "ana", password: "s3cret-pass", code: "482913" },
};
const form = { origin: "https://system.example.com", path: "/a", target: "/a", button: "send", fields: [] };

/** Waits for a place and signs in, as the Runtime does; what refused, or the first page. */
async function open(
  sessions: BrowserSessions,
  site: SiteStart = person,
): Promise<SessionSignedIn | SessionRefused>
{
  const opened = await sessions.open(ownerOf("runtime"), {}, never);
  if (opened.status === "REFUSED") return opened;
  return sessions.signIn("runtime", opened.sessionId, site, never);
}

describe("The sessions of a pod", () =>
{
  it("gives a place with the pod's address, starts no browser before the sign-in, and then gives the first page without the secrets", async () =>
  {
    const { sessions, engine } = setup();
    const opened = await sessions.open(ownerOf("runtime"), {}, never);
    expect(opened).toEqual({ status: "OPENED", sessionId: "session-1", pod: "10.0.0.7:3000" });
    expect(engine.started).toHaveLength(0);
    const signedIn = await sessions.signIn("runtime", "session-1", person, never);
    if (signedIn.status !== "SIGNED_IN") throw new Error("not signed in");
    expect(signedIn.page).toContain("Welcome ana");
    expect(signedIn.page).not.toContain("s3cret-pass");
    expect(engine.started).toHaveLength(1);
  });

  it("takes no action before the sign-in and no second sign-in, and gives a session only to whoever asked for it", async () =>
  {
    const { sessions } = setup();
    await sessions.open(ownerOf("runtime"), {}, never);
    const refused = { status: "REFUSED", code: "INVALID_REQUEST" };
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toEqual(refused);
    expect(await sessions.signIn("other", "session-1", person, never)).toMatchObject({
      code: "UNKNOWN_SESSION",
    });
    expect(await sessions.signIn("runtime", "session-1", person, never)).toMatchObject({
      status: "SIGNED_IN",
    });
    expect(await sessions.signIn("runtime", "session-1", person, never)).toEqual(refused);
  });

  it("gives the seconds the place was held when a session ends, and the same again after", async () =>
  {
    const { sessions } = setup();
    await open(sessions);
    expect(await sessions.useOf("runtime", "session-1")).toEqual({ machineSeconds: null });
    expect(await sessions.close("runtime", "session-1")).toEqual({ machineSeconds: 7 });
    expect(await sessions.close("runtime", "session-1")).toEqual({ machineSeconds: 7 });
    expect(await sessions.useOf("runtime", "session-1")).toEqual({ machineSeconds: 7 });
    expect(await sessions.useOf("other", "session-1")).toBeNull();
    expect(await sessions.close("runtime", "never-was")).toBeNull();
  });

  it("ends a session whose place the line took away, and closes its browser", async () =>
  {
    const { sessions, engine, line, inLine } = setup();
    await open(sessions);
    await line.end("session-1");
    await inLine.keepAlive();
    await vi.waitFor(() => expect(engine.started[0]?.closed).toBe(1));
    expect(sessions.count).toBe(0);
    expect(inLine.open).toBe(0);
  });

  it("closes a browser that was still starting when its session ended", async () =>
  {
    const { sessions, engine } = setup();
    let started: () => void = () => undefined;
    const start = engine.start.bind(engine);
    engine.start = async () =>
    {
      await new Promise<void>((resolve) =>
      {
        started = resolve;
      });
      return start();
    };
    await sessions.open(ownerOf("runtime"), {}, never);
    const signingIn = sessions.signIn("runtime", "session-1", person, never);
    await sessions.close("runtime", "session-1");
    started();
    expect(await signingIn).toEqual({ status: "REFUSED", code: "SITE_ERROR", machineSeconds: 7 });
    expect(engine.started[0]?.closed).toBe(1);
  });

  it("cuts every occurrence of a secret out of a text and leaves the rest", () =>
  {
    expect(withoutSecrets("a s3cret b s3cret c 482913", ["s3cret", "482913", ""])).toBe(
      "a [hidden] b [hidden] c [hidden]",
    );
  });

  it("cuts the password and the code out of the pages of later actions too", async () =>
  {
    const { sessions, engine } = setup();
    engine.prepare = (session) =>
    {
      session.act_ = () => Promise.resolve({ page: "You typed s3cret-pass and 482913", sent: false });
    };
    await open(sessions);
    const done = await sessions.act("runtime", "session-1", { action: "read" }, never);
    expect(done).toEqual({ status: "DONE", page: "You typed [hidden] and [hidden]", sent: false });
  });

  it("opens a site that has no sign-in, and gives what a page says to keep and what a form is, without the secrets", async () =>
  {
    const { sessions, engine } = setup(2);
    const visit = await open(sessions, { siteUrl: "https://city.example.com/", signIn: null });
    expect(visit).toEqual({ status: "SIGNED_IN", page: "Welcome visitor, your password  is hidden" });
    engine.prepare = (session) =>
    {
      const content = {
        address: "https://system.example.com/a?p=s3cret-pass",
        html: "<p>It is s3cret-pass</p>",
        text: "It is s3cret-pass",
      };
      session.act_ = (action) =>
        Promise.resolve({
          page: "page",
          sent: false,
          ...(action.action === "read" ? { content } : { form }),
        });
    };
    await open(sessions);
    expect(await sessions.act("runtime", "session-2", { action: "read" }, never)).toMatchObject({
      content: {
        address: "https://system.example.com/a?p=[hidden]",
        html: "<p>It is [hidden]</p>",
        text: "It is [hidden]",
      },
    });
    expect(await sessions.act("runtime", "session-2", { action: "form", button: { ref: 1 } }, never))
      .toMatchObject({
        form,
      });
  });

  it("gives what a form holds without the secrets of the sign-in, and a box that holds one with no value", async () =>
  {
    const { engine, sessions } = setup(2);
    const box = { ref: 1, name: "a", label: "A", kind: "TEXT", editable: true } as const;
    const details = {
      buttonRef: 3,
      boxes: [{ ...box, value: "permit" }, { ...box, ref: 2, value: "it is s3cret-pass" }],
      targetAddress: "https://system.example.com/ask?p=s3cret-pass",
      regionDigest: "ab",
      hiddenNames: ["token"],
    };
    engine.prepare = (session) =>
    {
      session.act_ = () => Promise.resolve({ page: "page", sent: false, details });
    };
    await open(sessions);
    const done = await sessions.act("runtime", "session-1", { action: "form", button: { ref: 3 } }, never);
    expect(done).toMatchObject({ status: "DONE" });
    expect("details" in done ? done.details : null).toEqual({
      ...details,
      boxes: [{ ...box, value: "permit" }, { ...box, ref: 2, kind: "OTHER" }],
      targetAddress: "https://system.example.com/ask?p=[hidden]",
    });
  });

  it("opens only so many pages, and still reads and ends the one it is in", async () =>
  {
    const { sessions } = setup(2, { maxPages: 3 });
    await open(sessions);
    const url = "https://system.example.com/a";
    expect(await sessions.act("runtime", "session-1", { action: "open", url }, never)).toMatchObject({
      status: "DONE",
    });
    expect(await sessions.act("runtime", "session-1", { action: "follow", ref: 1 }, never)).toMatchObject({
      status: "DONE",
    });
    expect(await sessions.act("runtime", "session-1", { action: "open", url }, never)).toEqual({
      status: "REFUSED",
      code: "PAGE_LIMIT",
    });
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toMatchObject({
      status: "DONE",
    });
  });

  it("refuses a site that is not a public address, with no browser, and gives its place back", async () =>
  {
    const { sessions, engine } = setup(1);
    const refused = await open(sessions, { ...person, siteUrl: "http://10.0.0.5/" });
    expect(refused).toEqual({ status: "REFUSED", code: "OFF_SITE", machineSeconds: 7 });
    expect(engine.started).toHaveLength(0);
    expect(await open(sessions)).toMatchObject({ status: "SIGNED_IN" });
  });

  it("says BUSY when no place came in its time, and gives the place back when a session ends", async () =>
  {
    const { sessions } = setup(2);
    expect(await open(sessions)).toMatchObject({ status: "SIGNED_IN" });
    expect(await open(sessions)).toMatchObject({ status: "SIGNED_IN" });
    expect(await open(sessions)).toEqual({ status: "REFUSED", code: "BUSY" });
    await sessions.close("runtime", "session-1");
    expect(await open(sessions)).toMatchObject({ status: "SIGNED_IN" });
  });

  it("keeps no session for a sign-in that failed: the browser is closed and the place is free", async () =>
  {
    const { sessions, engine } = setup(1);
    engine.prepare = (session) =>
    {
      session.signIn_ = () => Promise.reject(new SessionFailure("WRONG_CREDENTIALS", "no"));
    };
    expect(await open(sessions)).toEqual({
      status: "REFUSED",
      code: "WRONG_CREDENTIALS",
      machineSeconds: 7,
    });
    expect(engine.started[0]?.closed).toBe(1);
    expect(sessions.count).toBe(0);
    engine.prepare = () => undefined;
    expect(await open(sessions)).toMatchObject({ status: "SIGNED_IN" });
  });

  it("tells an unexpected failure of the sign-in as a site error, never with the failure's own text", async () =>
  {
    const { sessions, engine } = setup();
    engine.prepare = (session) =>
    {
      session.signIn_ = () => Promise.reject(new Error("net::ERR s3cret-pass"));
    };
    expect(await open(sessions)).toEqual({
      status: "REFUSED",
      code: "SITE_ERROR",
      machineSeconds: 7,
    });
  });

  it("answers UNKNOWN_SESSION for a session that does not exist, one that ended and one of another caller", async () =>
  {
    const { sessions } = setup();
    await open(sessions);
    expect(await sessions.act("runtime", "nope", { action: "read" }, never)).toEqual({
      status: "REFUSED",
      code: "UNKNOWN_SESSION",
    });
    expect(await sessions.act("other", "session-1", { action: "read" }, never)).toEqual({
      status: "REFUSED",
      code: "UNKNOWN_SESSION",
    });
    await sessions.close("runtime", "session-1");
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toEqual({
      status: "REFUSED",
      code: "UNKNOWN_SESSION",
    });
    // Ending what is already gone is not an error.
    await sessions.close("runtime", "session-1");
  });

  it("refuses a second action while one is running, with SESSION_BUSY", async () =>
  {
    const { sessions, engine } = setup();
    let finish: () => void = () => undefined;
    engine.prepare = (session) =>
    {
      session.act_ = () =>
        new Promise<ActionResult>((resolve) =>
        {
          finish = () => resolve({ page: "done", sent: false });
        });
    };
    await open(sessions);
    const first = sessions.act("runtime", "session-1", { action: "read" }, never);
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toEqual({
      status: "REFUSED",
      code: "SESSION_BUSY",
    });
    finish();
    expect(await first).toMatchObject({ status: "DONE" });
  });

  it("ends a session that was idle for a minute, and one that passed five minutes even when it is busy", async () =>
  {
    const { sessions, engine, advance } = setup();
    await open(sessions);
    advance(59_000);
    await sessions.sweep();
    expect(sessions.count).toBe(1);
    advance(2000);
    await sessions.sweep();
    expect(sessions.count).toBe(0);
    expect(engine.started[0]?.closed).toBe(1);

    await open(sessions);
    for (let step = 0; step < 6; step += 1)
    {
      advance(50_000);
      await sessions.act("runtime", "session-2", { action: "read" }, never);
    }
    await sessions.sweep();
    expect(sessions.count).toBe(0);
    expect(await sessions.act("runtime", "session-2", { action: "read" }, never)).toEqual({
      status: "REFUSED",
      code: "UNKNOWN_SESSION",
    });
  });

  it("takes no new session once it is leaving, and lets the ones it holds go on", async () =>
  {
    const { sessions } = setup();
    await open(sessions);
    sessions.leave();
    expect(sessions.isLeaving).toBe(true);
    expect(await open(sessions)).toEqual({ status: "REFUSED", code: "LEAVING" });
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toMatchObject({
      status: "DONE",
    });
  });

  it("tells a form that was not sent with its reason, and one that may have been sent without one", async () =>
  {
    const { sessions, engine } = setup();
    const submit: SessionAction = {
      action: "submit",
      fields: [{ ref: 1, value: "a" }],
      button: { ref: 2 },
      form,
    };
    engine.prepare = (session) =>
    {
      session.act_ = () => Promise.reject(new NotSentError("MISMATCH"));
    };
    await open(sessions);
    expect(await sessions.act("runtime", "session-1", submit, never)).toEqual({
      status: "REFUSED",
      code: "NOT_SENT",
      reason: "MISMATCH",
    });
    const held = engine.started[0];
    if (held === undefined) throw new Error("no session was started");
    held.act_ = () => Promise.reject(new MayHaveBeenSentError());
    expect(await sessions.act("runtime", "session-1", submit, never)).toEqual({
      status: "REFUSED",
      code: "MAY_HAVE_BEEN_SENT",
    });
  });

  it("tells a form that ran out of time as one that may have been sent, and ends the session", async () =>
  {
    const { sessions, engine } = setup(2, { actionMs: 20 });
    engine.prepare = (session) =>
    {
      session.act_ = () => new Promise<ActionResult>(() => undefined);
    };
    await open(sessions);
    const submit: SessionAction = { action: "submit", fields: [], button: { ref: 1 }, form };
    expect(await sessions.act("runtime", "session-1", submit, never)).toEqual({
      status: "REFUSED",
      code: "MAY_HAVE_BEEN_SENT",
      machineSeconds: 7,
    });
    expect(sessions.count).toBe(0);
    expect(engine.started[0]?.closed).toBe(1);
  });

  it("tells any other action that ran out of time as a site error", async () =>
  {
    const { sessions, engine } = setup(2, { actionMs: 20 });
    engine.prepare = (session) =>
    {
      session.act_ = () => new Promise<ActionResult>(() => undefined);
    };
    await open(sessions);
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toEqual({
      status: "REFUSED",
      code: "SITE_ERROR",
      machineSeconds: 7,
    });
  });

  it("logs the event and the outcome of each call and never an address, a name, a password or a page", async () =>
  {
    const { sessions, lines } = setup();
    await open(sessions);
    await sessions.act("runtime", "session-1", { action: "read" }, never);
    await sessions.close("runtime", "session-1");
    const text = JSON.stringify(lines);
    expect(lines.at(-1)?.machineSeconds).toBe(7);
    expect(lines.map((line) => line.event)).toEqual(["OPENED", "SIGNED_IN", "ACTION", "CLOSED"]);
    for (const secret of ["s3cret-pass", "482913", "ana", "system.example.com"])
    {
      expect(text).not.toContain(secret);
    }
  });
});
