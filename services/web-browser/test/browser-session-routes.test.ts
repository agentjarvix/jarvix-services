import { AccessKeysUnavailable, AccessRefused, type AccessVerifier } from "@agentjarvix/sdk/access";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { BrowserSessions, type SessionLogLine } from "../src/application/browser-sessions.ts";
import {
  type ActionResult,
  type IBrowserSession,
  type ISessionEngine,
  NotSentError,
  type SessionAction,
  SessionFailure,
  type SignInCredentials,
} from "../src/domain/browser-session.ts";
import { Lane } from "../src/domain/services/lane.ts";
import { addressRules } from "../src/domain/services/request-address.ts";
import { webBrowserHttpServer } from "../src/infrastructure/mcp/web-browser-mcp-server.ts";

class FakeSession implements IBrowserSession
{
  public static signInFailure: SessionFailure | null = null;
  public static nextAction: (action: SessionAction) => Promise<ActionResult> = () =>
    Promise.resolve({ page: "Page: Home", sent: false });

  public signIn(credentials: SignInCredentials): Promise<string>
  {
    if (FakeSession.signInFailure !== null) return Promise.reject(FakeSession.signInFailure);
    return Promise.resolve(`Page: Home, for ${credentials.username} with ${credentials.password}`);
  }

  public act(action: SessionAction): Promise<ActionResult>
  {
    return FakeSession.nextAction(action);
  }

  public close(): Promise<void>
  {
    return Promise.resolve();
  }
}

const engine: ISessionEngine = { start: () => Promise.resolve(new FakeSession()) };
const lines: SessionLogLine[] = [];
let counter = 0;
let sessions: BrowserSessions;
let server: Server;
let url: URL;

const verify: AccessVerifier = (access) =>
{
  if (access === "runtime") return Promise.resolve("runtime");
  if (access === "stranger") return Promise.resolve("some-agent");
  if (access === "keys-down") return Promise.reject(new AccessKeysUnavailable("jwks"));
  return Promise.reject(new AccessRefused("signature"));
};

beforeAll(async () =>
{
  sessions = new BrowserSessions({
    engine,
    places: new Lane(1),
    settings: { pod: "10.0.0.7:3000", totalMs: 300_000, idleMs: 60_000, actionMs: 5000 },
    log: (line) => lines.push(line),
    now: () => Date.now(),
    newId: () => `s${String(++counter)}`,
    isSiteAllowed: addressRules(undefined).isSiteAllowed,
  });
  server = webBrowserHttpServer({
    verify,
    trustedClients: new Set(["runtime"]),
    pages: {
      lanes: { CONVERSATION: new Lane(1), SITE: new Lane(1) },
      renderer: { render: () => Promise.reject(new Error("not used")), close: () => Promise.resolve() },
      settings: { conversationMs: 8000, siteMs: 20000, maxBytes: 1024 },
      log: () => undefined,
      now: () => Date.now(),
    },
    sessions,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port");
  url = new URL(`http://127.0.0.1:${String(address.port)}`);
});

afterAll(async () =>
{
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function call(method: string, path: string, body?: unknown, access = "runtime"): Promise<Response>
{
  return fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const OpenedSchema = z.object({ sessionId: z.string(), pod: z.string(), page: z.string() });

const signIn = { siteUrl: "https://system.example.com/", username: "ana", password: "s3cret-pass" };

describe("The calls of the sessions", () =>
{
  it("refuses a call with no access, a refused one, keys that are down and a client that is not trusted", async () =>
  {
    const bare = await fetch(new URL("/sessions", url), { method: "POST", body: "{}" });
    expect(bare.status).toBe(401);
    expect((await call("POST", "/sessions", signIn, "forged")).status).toBe(401);
    expect((await call("POST", "/sessions", signIn, "keys-down")).status).toBe(503);
    expect((await call("POST", "/sessions", signIn, "stranger")).status).toBe(403);
  });

  it("opens a session and answers its id, the pod's address and the first page, then acts, and ends it", async () =>
  {
    const opened = await call("POST", "/sessions", signIn);
    expect(opened.status).toBe(200);
    const body = OpenedSchema.parse(await opened.json());
    expect(body.pod).toBe("10.0.0.7:3000");
    expect(body.page).toContain("for ana");
    expect(body.page).not.toContain("s3cret-pass");
    const acted = await call("POST", `/sessions/${body.sessionId}/actions`, { action: "read" });
    expect(acted.status).toBe(200);
    expect(await acted.json()).toEqual({ page: "Page: Home" });
    expect((await call("DELETE", `/sessions/${body.sessionId}`)).status).toBe(204);
    // Ending it again, or one that never existed, is not an error.
    expect((await call("DELETE", `/sessions/${body.sessionId}`)).status).toBe(204);
    expect((await call("DELETE", "/sessions/unknown")).status).toBe(204);
    const gone = await call("POST", `/sessions/${body.sessionId}/actions`, { action: "read" });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ code: "UNKNOWN_SESSION" });
  });

  it("answers BUSY with 503 when the places are full", async () =>
  {
    const first = await call("POST", "/sessions", signIn);
    const { sessionId } = OpenedSchema.parse(await first.json());
    const second = await call("POST", "/sessions", signIn);
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({ code: "BUSY" });
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("answers a body that is not what the call takes with INVALID_REQUEST", async () =>
  {
    const cases: [string, unknown][] = [
      ["/sessions", { siteUrl: "https://x.example.com/" }],
      ["/sessions", { ...signIn, extra: true }],
      ["/sessions", { ...signIn, siteUrl: "" }],
    ];
    for (const [path, body] of cases)
    {
      const refused = await call("POST", path, body);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ code: "INVALID_REQUEST" });
    }
    const raw = await fetch(new URL("/sessions", url), {
      method: "POST",
      headers: { authorization: "Bearer runtime" },
      body: "not json",
    });
    expect(raw.status).toBe(400);
    const big = await call("POST", "/sessions", { ...signIn, username: "a".repeat(100_000) });
    expect(big.status).toBe(400);
  });

  it("answers an action that is not one of the six, or has the wrong fields, with INVALID_REQUEST", async () =>
  {
    const first = await call("POST", "/sessions", signIn);
    const { sessionId } = OpenedSchema.parse(await first.json());
    for (const body of [
      { action: "scroll" },
      { action: "follow" },
      { action: "follow", ref: 0 },
      { action: "read", x: 1 },
    ])
    {
      expect((await call("POST", `/sessions/${sessionId}/actions`, body)).status).toBe(400);
    }
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("tells a sign-in that failed by its code, and keeps no session", async () =>
  {
    FakeSession.signInFailure = new SessionFailure("CODE_NEEDED", "code");
    const refused = await call("POST", "/sessions", signIn);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ code: "CODE_NEEDED" });
    FakeSession.signInFailure = null;
    expect(sessions.count).toBe(0);
  });

  it("tells a form that was not sent with its reason, and one that was sent with sent: true", async () =>
  {
    const first = await call("POST", "/sessions", signIn);
    const { sessionId } = OpenedSchema.parse(await first.json());
    const submit = { action: "submit", fields: [{ ref: 1, value: "x" }], button: { ref: 2 } };
    FakeSession.nextAction = () => Promise.reject(new NotSentError("MISSING_BUTTON"));
    const notSent = await call("POST", `/sessions/${sessionId}/actions`, submit);
    expect(notSent.status).toBe(422);
    expect(await notSent.json()).toEqual({ code: "NOT_SENT", reason: "MISSING_BUTTON" });
    FakeSession.nextAction = () => Promise.resolve({ page: "Thanks", sent: true });
    const sent = await call("POST", `/sessions/${sessionId}/actions`, submit);
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ page: "Thanks", sent: true });
    FakeSession.nextAction = () => Promise.resolve({ page: "Page: Home", sent: false });
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("never writes a password in a log line", () =>
  {
    expect(JSON.stringify(lines)).not.toContain("s3cret-pass");
  });

  it("answers /ready with 200, and with 503 once the pod is leaving, with no access asked", async () =>
  {
    const ready = await fetch(new URL("/ready", url));
    expect(ready.status).toBe(200);
    sessions.leave();
    expect((await fetch(new URL("/ready", url))).status).toBe(503);
    const leaving = await call("POST", "/sessions", signIn);
    expect(leaving.status).toBe(503);
    expect(await leaving.json()).toEqual({ code: "LEAVING" });
  });

  it("answers 404 for any other path and 405 for a method a session path does not take", async () =>
  {
    expect((await call("GET", "/other")).status).toBe(404);
    expect((await call("GET", "/sessions")).status).toBe(405);
  });
});

describe("The test exception to the rule of public addresses", () =>
{
  it("is off unless it is set: a private address is refused as a site and as a request", () =>
  {
    const rules = addressRules(undefined);
    expect(rules.isSiteAllowed("http://127.0.0.1:8080/")).toBe(false);
    expect(rules.allowRequest("http://127.0.0.1:8080/x")).toBe(false);
    expect(rules.isSiteAllowed("https://system.example.com/")).toBe(true);
  });

  it("lets through only the one origin it is given, and nothing else that is private", () =>
  {
    const rules = addressRules("http://127.0.0.1:8080");
    expect(rules.isSiteAllowed("http://127.0.0.1:8080/login")).toBe(true);
    expect(rules.allowRequest("http://127.0.0.1:8080/a.js")).toBe(true);
    expect(rules.allowRequest("http://127.0.0.1:9090/")).toBe(false);
    expect(rules.allowRequest("http://10.0.0.5:8080/")).toBe(false);
  });
});
