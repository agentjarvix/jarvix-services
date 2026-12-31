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
  type SiteStart,
} from "../src/domain/browser-session.ts";
import { addressRules } from "../src/domain/services/request-address.ts";
import { webBrowserHttpServer } from "../src/infrastructure/mcp/web-browser-mcp-server.ts";
import { MemoryBrowserLine, podOf } from "./memory-browser-line.ts";

class FakeSession implements IBrowserSession
{
  public static signInFailure: SessionFailure | null = null;
  public static nextAction: (action: SessionAction) => Promise<ActionResult> = () =>
    Promise.resolve({ page: "Page: Home", sent: false });

  public start({ signIn }: SiteStart): Promise<string>
  {
    if (FakeSession.signInFailure !== null) return Promise.reject(FakeSession.signInFailure);
    return Promise.resolve(
      `Page: Home, for ${signIn?.username ?? "anyone"} with ${signIn?.password ?? "nothing"}`,
    );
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
  const places = podOf(new MemoryBrowserLine(), { session: 1 });
  sessions = new BrowserSessions({
    engine,
    places,
    settings: { totalMs: 300_000, idleMs: 60_000, actionMs: 5000, waitMs: 50, maxPages: 50 },
    log: (line) => lines.push(line),
    now: () => Date.now(),
    isSiteAllowed: addressRules(undefined).isSiteAllowed,
  });
  server = webBrowserHttpServer({
    verify,
    trustedClients: new Set(["runtime"]),
    pages: {
      places,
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

const forTenant: Readonly<Record<string, string>> = {
  "x-jarvix-platform": "app",
  "x-jarvix-tenant": "tenant-a",
  "x-jarvix-agent": "agent-1",
};

function call(
  method: string,
  path: string,
  body?: unknown,
  access = "runtime",
  headers = forTenant,
): Promise<Response>
{
  return fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${access}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const OpenedSchema = z.strictObject({ sessionId: z.string(), pod: z.string() });

const signIn = { siteUrl: "https://system.example.com/", username: "ana", password: "s3cret-pass" };

const UsageSchema = z.strictObject({ items: z.array(z.unknown()) });

/** Gets a place and signs in; the id of the session. */
async function openSession(): Promise<string>
{
  const { sessionId } = OpenedSchema.parse(await (await call("POST", "/sessions", {})).json());
  expect((await call("POST", `/sessions/${sessionId}/sign-in`, signIn)).status).toBe(200);
  return sessionId;
}

const approvedForm = {
  origin: "https://system.example.com",
  path: "/a",
  target: "/a",
  button: "send",
  fields: [],
};

const unknownSession = "/sessions/00000000-0000-4000-8000-000000000000";

describe("The calls of the sessions", () =>
{
  it("refuses a call with no access, a refused one, keys that are down and a client that is not trusted", async () =>
  {
    const bare = await fetch(new URL("/sessions", url), { method: "POST", body: "{}" });
    expect(bare.status).toBe(401);
    expect((await call("POST", "/sessions", {}, "forged")).status).toBe(401);
    expect((await call("POST", "/sessions", {}, "keys-down")).status).toBe(503);
    expect((await call("POST", "/sessions", {}, "stranger")).status).toBe(403);
  });

  it("needs the application and the tenant that the session is for", async () =>
  {
    expect((await call("POST", "/sessions", {}, "runtime", {})).status).toBe(400);
    expect((await call("POST", "/sessions", {}, "runtime", { "x-jarvix-tenant": "tenant-a" })).status).toBe(
      400,
    );
  });

  it("gives a place, signs in, acts, and answers the end with how long the place was held", async () =>
  {
    const opened = await call("POST", "/sessions", { tenantMost: 2 });
    expect(opened.status).toBe(200);
    const { sessionId, pod } = OpenedSchema.parse(await opened.json());
    expect(pod).toBe("10.0.0.7:3000");
    const signedIn = await call("POST", `/sessions/${sessionId}/sign-in`, signIn);
    expect(signedIn.status).toBe(200);
    expect(await signedIn.json()).toEqual({ page: "Page: Home, for ana with [hidden]" });
    const acted = await call("POST", `/sessions/${sessionId}/actions`, { action: "read" });
    expect(acted.status).toBe(200);
    expect(await acted.json()).toEqual({ page: "Page: Home" });
    expect(await (await call("GET", `/sessions/${sessionId}/use`)).json()).toEqual({ machineSeconds: null });
    // Ending it again gives the same time.
    for (const method of ["DELETE", "DELETE"])
    {
      const ended = await call(method, `/sessions/${sessionId}`);
      expect(ended.status).toBe(200);
      expect(await ended.json()).toEqual({ machineSeconds: 7 });
    }
    expect(await (await call("GET", `/sessions/${sessionId}/use`)).json()).toEqual({ machineSeconds: 7 });
    const gone = await call("POST", `/sessions/${sessionId}/actions`, { action: "read" });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ code: "UNKNOWN_SESSION" });
    expect((await call("DELETE", unknownSession)).status).toBe(404);
    expect((await call("GET", `${unknownSession}/use`)).status).toBe(404);
  });

  it("answers BUSY with 503 when no place came in the time of the line", async () =>
  {
    const sessionId = await openSession();
    const second = await call("POST", "/sessions", {});
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({ code: "BUSY" });
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("answers a body that is not what the call takes with INVALID_REQUEST", async () =>
  {
    const cases: [string, unknown][] = [
      ["/sessions", signIn],
      ["/sessions", { tenantMost: 0 }],
      [`${unknownSession}/sign-in`, { siteUrl: "https://x.example.com/", username: "ana" }],
      [`${unknownSession}/sign-in`, { ...signIn, extra: true }],
      [`${unknownSession}/sign-in`, { ...signIn, siteUrl: "" }],
    ];
    for (const [path, body] of cases)
    {
      const refused = await call("POST", path, body);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ code: "INVALID_REQUEST" });
    }
    const raw = await fetch(new URL("/sessions", url), {
      method: "POST",
      headers: { authorization: "Bearer runtime", ...forTenant },
      body: "not json",
    });
    expect(raw.status).toBe(400);
    const big = await call("POST", `${unknownSession}/sign-in`, { ...signIn, username: "a".repeat(100_000) });
    expect(big.status).toBe(400);
  });

  it("answers an action that is not one of the nine, or has the wrong fields, with INVALID_REQUEST", async () =>
  {
    const sessionId = await openSession();
    for (const body of [
      { action: "scroll" },
      { action: "follow" },
      { action: "follow", ref: 0 },
      { action: "read", x: 1 },
      { action: "open" },
      { action: "search", fields: [] },
      { action: "submit", fields: [], button: { ref: 1 } },
    ])
    {
      expect((await call("POST", `/sessions/${sessionId}/actions`, body)).status).toBe(400);
    }
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("opens a site alone, when it has no sign-in, and takes each action that opens, searches, describes and sends", async () =>
  {
    const { sessionId } = OpenedSchema.parse(await (await call("POST", "/sessions", {})).json());
    const site = await call("POST", `/sessions/${sessionId}/sign-in`, {
      siteUrl: "https://city.example.com/",
    });
    expect(await site.json()).toEqual({ page: "Page: Home, for anyone with nothing" });
    const form = {
      origin: "https://city.example.com",
      path: "/ask/*",
      target: "https://city.example.com/ask",
      button: "send",
      fields: [{ name: "subject", required: true }],
    };
    const normal = FakeSession.nextAction;
    FakeSession.nextAction = (action) => Promise.resolve({ page: action.action, sent: false, form });
    for (const body of [
      { action: "open", url: "https://city.example.com/hours?day=1" },
      { action: "search", fields: [{ ref: 1, value: "permit" }] },
      { action: "form", button: { ref: 2 } },
      { action: "submit", fields: [], button: { ref: 2 }, form },
    ])
    {
      const done = await call("POST", `/sessions/${sessionId}/actions`, body);
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ page: body.action, form });
    }
    FakeSession.nextAction = normal;
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("tells a sign-in that failed by its code, and keeps no session", async () =>
  {
    FakeSession.signInFailure = new SessionFailure("CODE_NEEDED", "code");
    const { sessionId } = OpenedSchema.parse(await (await call("POST", "/sessions", {})).json());
    const refused = await call("POST", `/sessions/${sessionId}/sign-in`, signIn);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ code: "CODE_NEEDED", machineSeconds: 7 });
    FakeSession.signInFailure = null;
    expect(sessions.count).toBe(0);
  });

  it("takes the boxes to fill with a form, and gives what it holds beside the page", async () =>
  {
    const sessionId = await openSession();
    const normal = FakeSession.nextAction;
    const details = {
      buttonRef: 2,
      boxes: [{
        ref: 1,
        name: "subject",
        label: "Subject",
        kind: "TEXT",
        editable: true,
        value: "x",
      }] as const,
      targetAddress: "https://city.example.com/ask/7",
      regionDigest: "ab",
      hiddenNames: ["token"],
    };
    let asked: unknown = null;
    FakeSession.nextAction = (action) =>
    {
      asked = action;
      return Promise.resolve({ page: "Ask", sent: false, details });
    };
    const action = { action: "form", button: { ref: 2 }, fields: [{ ref: 1, value: "x" }] };
    const described = await call("POST", `/sessions/${sessionId}/actions`, action);
    expect(described.status).toBe(200);
    expect(await described.json()).toEqual({ page: "Ask", ...details });
    expect(asked).toEqual(action);
    FakeSession.nextAction = normal;
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("tells the status that the site answered with, beside the page", async () =>
  {
    const sessionId = await openSession();
    const normal = FakeSession.nextAction;
    FakeSession.nextAction = () => Promise.resolve({ page: "Not here", sent: false, httpStatus: 404 });
    const gone = await call("POST", `/sessions/${sessionId}/actions`, {
      action: "open",
      url: "https://city.example.com/old",
    });
    expect(gone.status).toBe(200);
    expect(await gone.json()).toEqual({ page: "Not here", status: 404 });
    FakeSession.nextAction = normal;
    await call("DELETE", `/sessions/${sessionId}`);
  });

  it("tells a form that was not sent with its reason, and one that was sent with sent: true", async () =>
  {
    const sessionId = await openSession();
    const submit = {
      action: "submit",
      fields: [{ ref: 1, value: "x" }],
      button: { ref: 2 },
      form: approvedForm,
    };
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

  it("gives the time of every request that ended in a period, and refuses a period that is not one", async () =>
  {
    const sessionId = await openSession();
    await call("DELETE", `/sessions/${sessionId}`);
    const platform = { "x-jarvix-platform": "app" };
    const period = "from=2026-12-31T00:00:00Z&to=2027-01-01T00:00:00-03:00";
    const usage = UsageSchema.parse(
      await (await call("GET", `/usage?${period}`, undefined, "runtime", platform)).json(),
    );

    expect(usage.items.at(-1)).toEqual({
      requestId: sessionId,
      tenantId: "tenant-a",
      agentId: "agent-1",
      kind: "browser",
      machineSeconds: 7,
      finishedAt: "2026-12-31T00:00:00.000Z",
    });
    const after = await call("GET", `/usage?${period}&after=${sessionId}`);
    expect(await after.json()).toEqual({ items: [] });
    const other = { "x-jarvix-platform": "other" };
    expect(await (await call("GET", `/usage?${period}`, undefined, "runtime", other)).json()).toEqual({
      items: [],
    });
    expect((await call("GET", `/usage?${period}`, undefined, "runtime", {})).status).toBe(400);
    expect((await call("GET", "/usage?from=yesterday&to=today")).status).toBe(400);
    expect((await call("GET", `/usage?${period}`, undefined, "stranger")).status).toBe(403);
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
    const leaving = await call("POST", "/sessions", {});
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
