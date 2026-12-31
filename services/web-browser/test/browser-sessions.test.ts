import { describe, expect, it } from "vitest";
import { BrowserSessions, type SessionLogLine, withoutSecrets } from "../src/application/browser-sessions.ts";
import {
  type ActionResult,
  type IBrowserSession,
  type ISessionEngine,
  MayHaveBeenSentError,
  NotSentError,
  type SessionAction,
  SessionFailure,
  type SignInCredentials,
} from "../src/domain/browser-session.ts";
import { Lane } from "../src/domain/services/lane.ts";
import { isOpenableAddress } from "../src/domain/services/request-address.ts";

/** A browser that does what the test sets. */
class FakeSession implements IBrowserSession
{
  public closed = 0;
  public signIn_: (credentials: SignInCredentials) => Promise<string> = (credentials) =>
    Promise.resolve(`Welcome ${credentials.username}, your password ${credentials.password} is hidden`);
  public act_: (action: SessionAction) => Promise<ActionResult> = () =>
    Promise.resolve({ page: "page", sent: false });

  public signIn(credentials: SignInCredentials): Promise<string>
  {
    return this.signIn_(credentials);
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
}

function setup(places = 2, settings: SetupSettings = {})
{
  let moment = 1_000_000;
  let counter = 0;
  const engine = new FakeEngine();
  const lines: SessionLogLine[] = [];
  const sessions = new BrowserSessions({
    engine,
    places: new Lane(places),
    settings: { pod: "10.0.0.7:3000", totalMs: 300_000, idleMs: 60_000, actionMs: settings.actionMs ?? 5000 },
    log: (line) => lines.push(line),
    now: () => moment,
    newId: () => `session-${String(++counter)}`,
    isSiteAllowed: isOpenableAddress,
  });
  return {
    engine,
    lines,
    sessions,
    advance: (milliseconds: number): void =>
    {
      moment += milliseconds;
    },
  };
}

const never = new AbortController().signal;
const person = {
  siteUrl: "https://system.example.com/login",
  username: "ana",
  password: "s3cret-pass",
  code: "482913",
};

describe("The sessions of a pod", () =>
{
  it("opens a session in its own browser and gives its id, the pod's address and the first page without the secrets", async () =>
  {
    const { sessions, engine } = setup();
    const opened = await sessions.open("runtime", person, never);
    expect(opened).toMatchObject({ status: "OPENED", sessionId: "session-1", pod: "10.0.0.7:3000" });
    if (opened.status !== "OPENED") throw new Error("not opened");
    expect(opened.page).toContain("Welcome ana");
    expect(opened.page).not.toContain("s3cret-pass");
    expect(engine.started).toHaveLength(1);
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
    await sessions.open("runtime", person, never);
    const done = await sessions.act("runtime", "session-1", { action: "read" }, never);
    expect(done).toEqual({ status: "DONE", page: "You typed [hidden] and [hidden]", sent: false });
  });

  it("refuses a site that is not a public address, without taking a place", async () =>
  {
    const { sessions, engine } = setup(1);
    const refused = await sessions.open("runtime", { ...person, siteUrl: "http://10.0.0.5/" }, never);
    expect(refused).toEqual({ status: "REFUSED", code: "OFF_SITE" });
    expect(engine.started).toHaveLength(0);
    expect(await sessions.open("runtime", person, never)).toMatchObject({ status: "OPENED" });
  });

  it("says BUSY when every place is taken, and gives the place back when a session ends", async () =>
  {
    const { sessions } = setup(2);
    expect(await sessions.open("runtime", person, never)).toMatchObject({ status: "OPENED" });
    expect(await sessions.open("runtime", person, never)).toMatchObject({ status: "OPENED" });
    expect(await sessions.open("runtime", person, never)).toEqual({ status: "REFUSED", code: "BUSY" });
    await sessions.close("runtime", "session-1");
    expect(await sessions.open("runtime", person, never)).toMatchObject({ status: "OPENED" });
  });

  it("keeps no session for a sign-in that failed: the browser is closed and the place is free", async () =>
  {
    const { sessions, engine } = setup(1);
    engine.prepare = (session) =>
    {
      session.signIn_ = () => Promise.reject(new SessionFailure("WRONG_CREDENTIALS", "no"));
    };
    expect(await sessions.open("runtime", person, never)).toEqual({
      status: "REFUSED",
      code: "WRONG_CREDENTIALS",
    });
    expect(engine.started[0]?.closed).toBe(1);
    expect(sessions.count).toBe(0);
    engine.prepare = () => undefined;
    expect(await sessions.open("runtime", person, never)).toMatchObject({ status: "OPENED" });
  });

  it("tells an unexpected failure of the sign-in as a site error, never with the failure's own text", async () =>
  {
    const { sessions, engine } = setup();
    engine.prepare = (session) =>
    {
      session.signIn_ = () => Promise.reject(new Error("net::ERR s3cret-pass"));
    };
    expect(await sessions.open("runtime", person, never)).toEqual({ status: "REFUSED", code: "SITE_ERROR" });
  });

  it("answers UNKNOWN_SESSION for a session that does not exist, one that ended and one of another caller", async () =>
  {
    const { sessions } = setup();
    await sessions.open("runtime", person, never);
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
    await sessions.open("runtime", person, never);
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
    await sessions.open("runtime", person, never);
    advance(59_000);
    await sessions.sweep();
    expect(sessions.count).toBe(1);
    advance(2000);
    await sessions.sweep();
    expect(sessions.count).toBe(0);
    expect(engine.started[0]?.closed).toBe(1);

    await sessions.open("runtime", person, never);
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
    await sessions.open("runtime", person, never);
    sessions.leave();
    expect(sessions.isLeaving).toBe(true);
    expect(await sessions.open("runtime", person, never)).toEqual({ status: "REFUSED", code: "LEAVING" });
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toMatchObject({
      status: "DONE",
    });
  });

  it("tells a form that was not sent with its reason, and one that may have been sent without one", async () =>
  {
    const { sessions, engine } = setup();
    const submit: SessionAction = { action: "submit", fields: [{ ref: 1, value: "a" }], button: { ref: 2 } };
    engine.prepare = (session) =>
    {
      session.act_ = () => Promise.reject(new NotSentError("MISMATCH"));
    };
    await sessions.open("runtime", person, never);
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
    await sessions.open("runtime", person, never);
    const submit: SessionAction = { action: "submit", fields: [], button: { ref: 1 } };
    expect(await sessions.act("runtime", "session-1", submit, never)).toEqual({
      status: "REFUSED",
      code: "MAY_HAVE_BEEN_SENT",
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
    await sessions.open("runtime", person, never);
    expect(await sessions.act("runtime", "session-1", { action: "read" }, never)).toEqual({
      status: "REFUSED",
      code: "SITE_ERROR",
    });
  });

  it("logs the event and the outcome of each call and never an address, a name, a password or a page", async () =>
  {
    const { sessions, lines } = setup();
    await sessions.open("runtime", person, never);
    await sessions.act("runtime", "session-1", { action: "read" }, never);
    await sessions.close("runtime", "session-1");
    const text = JSON.stringify(lines);
    expect(lines.map((line) => line.event)).toEqual(["OPENED", "ACTION", "CLOSED"]);
    for (const secret of ["s3cret-pass", "482913", "ana", "system.example.com"])
    {
      expect(text).not.toContain(secret);
    }
  });
});
