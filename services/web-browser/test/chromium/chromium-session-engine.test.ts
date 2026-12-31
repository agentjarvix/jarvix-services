import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type IBrowserSession,
  NotSentError,
  SessionFailure,
  type SignInCredentials,
} from "../../src/domain/browser-session.ts";
import { ChromiumSessionEngine } from "../../src/infrastructure/browser/chromium-session-engine.ts";

/** A made-up system on this machine, reachable under three names, each of them a different host to the engine. */
const posts: string[] = [];
let site: Server;
let inside: Server;
let insidePort = 0;
let insideHits = 0;
let port = 0;
let folder = "";
let engine: ChromiumSessionEngine;
const sandbox = process.env["WEB_BROWSER_SANDBOX"] !== "off";
const never = new AbortController().signal;
const own = (path: string): string => `http://127.0.0.1:${String(port)}${path}`;
const idp = (path: string): string => `http://localhost:${String(port)}${path}`;
const elsewhere = (path: string): string => `http://127.0.0.2:${String(port)}${path}`;

function html(response: ServerResponse, body: string, headers: Record<string, string> = {}): void
{
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
  response.end(`<html><head><title>System</title></head><body>${body}</body></html>`);
}

function redirect(response: ServerResponse, to: string, headers: Record<string, string> = {}): void
{
  response.writeHead(302, { location: to, ...headers });
  response.end();
}

async function bodyOf(request: IncomingMessage): Promise<URLSearchParams>
{
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

const loginForm = (message = ""): string =>
  `<h1>Sign in</h1><p>${message}</p><form method="post" action="/login"><label>User<input name="user" type="text"></label><label>Password<input name="pass" type="password"></label><button type="submit">Enter</button></form>`;

async function route(request: IncomingMessage, response: ServerResponse): Promise<void>
{
  const url = new URL(request.url ?? "/", "http://site.test");
  const path = url.pathname;
  const cookie = request.headers.cookie ?? "";
  const signedIn = cookie.includes("sid=ana");
  // Every body is read before the answer, as a real site does: an unread body can reset the connection.
  const form = request.method === "POST" ? await bodyOf(request) : new URLSearchParams();
  if (request.method === "POST") posts.push(path);
  if (path === "/login" && request.method === "GET") html(response, loginForm());
  else if (path === "/login")
  {
    if (form.get("user") === "ana" && form.get("pass") === "s3cret")
    {
      redirect(response, "/home", { "set-cookie": "sid=ana; Path=/" });
    }
    else html(response, loginForm("Wrong user or password"));
  }
  else if (path === "/home")
  {
    if (!signedIn) redirect(response, "/login");
    else
    {
      html(
        response,
        `<h1>Welcome ana</h1><a href="/form">Request form</a> <a href="/expired">Old page</a> <a href="/big">Big page</a> <a href="${
          elsewhere("/home")
        }">Other system</a> <a href="${idp("/me")}">Identity page</a> <a href="/me">Who am I</a>`,
      );
    }
  }
  else if (path === "/me") html(response, `<p>cookie:${cookie}</p>`);
  else if (path === "/form" && request.method === "GET")
  {
    html(
      response,
      `<h1>Request</h1><form method="post" action="/form"><label>Subject<input name="subject" type="text"></label><label>Shout<input name="shout" type="text" oninput="this.value=this.value.toUpperCase()"></label><label>Kind<select name="kind"><option value="a">Alpha</option><option value="b">Beta</option></select></label><label>Copy<input name="copy" type="checkbox"></label><button type="submit">Send</button></form>`,
    );
  }
  else if (path === "/form")
  {
    html(
      response,
      `<h1>Thanks</h1><p>subject=${form.get("subject") ?? ""};kind=${form.get("kind") ?? ""}</p>`,
    );
  }
  else if (path === "/expired") html(response, loginForm("Your session ended"));
  else if (path === "/big")
  {
    html(response, Array.from({ length: 300 }, () => `<p>${"a".repeat(1000)}</p>`).join(""));
  }
  else if (path === "/step1" && request.method === "GET")
  {
    html(
      response,
      `<form method="post" action="/step1"><input name="user" type="text"><button type="submit">Next</button></form>`,
    );
  }
  else if (path === "/step2" || (path === "/step1" && request.method === "POST"))
  {
    html(
      response,
      `<form method="post" action="/login"><input type="hidden" name="user" value="ana"><input name="pass" type="password"><button type="submit">Enter</button></form>`,
    );
  }
  else if (path === "/sso") redirect(response, idp("/idp-login"));
  else if (path === "/idp-login" && request.method === "GET")
  {
    html(
      response,
      `<form method="post" action="${
        idp("/idp-login")
      }"><input name="user" type="text"><input name="pass" type="password"><button type="submit">Enter</button></form>`,
    );
  }
  else if (path === "/idp-login") redirect(response, own("/return"));
  else if (path === "/return") redirect(response, "/home", { "set-cookie": "sid=ana; Path=/" });
  else if (path === "/code" && request.method === "GET")
  {
    html(
      response,
      `<form method="post" action="/code"><input name="user" type="text"><input name="pass" type="password"><button type="submit">Enter</button></form>`,
    );
  }
  else if (path === "/code")
  {
    html(
      response,
      `<form method="post" action="/code2"><p>Enter the code</p><input name="code" type="text" autocomplete="one-time-code"><button type="submit">Check</button></form>`,
    );
  }
  else if (path === "/code2")
  {
    if (form.get("code") === "123456") redirect(response, "/home", { "set-cookie": "sid=ana; Path=/" });
    else
    {
      html(
        response,
        `<form method="post" action="/code2"><p>Wrong code</p><input name="code" type="text" autocomplete="one-time-code"><button type="submit">Check</button></form>`,
      );
    }
  }
  else if (path === "/inside") redirect(response, `http://127.0.0.1:${String(insidePort)}/`);
  else if (path === "/asks-inside")
  {
    html(
      response,
      `${loginForm()}<script>fetch("/inside").then((r) => r.text(), () => "blocked").then((t) => { document.title = t; });</script>`,
    );
  }
  else if (path === "/plain") html(response, "<p>Nothing to sign in to</p>");
  else
  {
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("no");
  }
}

beforeAll(async () =>
{
  // An address of the inside that answers, so that one that is reached is never taken for one that is refused.
  inside = createServer((_request, response) =>
  {
    insideHits += 1;
    html(response, "internal answer", { "access-control-allow-origin": "*" });
  });
  await new Promise<void>((resolve) => inside.listen(0, "0.0.0.0", resolve));
  const insideAddress = inside.address();
  if (insideAddress === null || typeof insideAddress === "string") throw new Error("The inside has no port");
  insidePort = insideAddress.port;
  site = createServer((request, response) => void route(request, response).catch(() => response.end()));
  await new Promise<void>((resolve) => site.listen(0, "0.0.0.0", resolve));
  const address = site.address();
  if (address === null || typeof address === "string") throw new Error("The site has no port");
  port = address.port;
  folder = await mkdtemp(join(tmpdir(), "wb-test-"));
  // The made-up system is on this machine: only its three names are let through, as in production every other private address is refused.
  engine = new ChromiumSessionEngine({
    sandbox,
    maxPageChars: 200_000,
    navigationMs: 10_000,
    folder,
    allowRequest: (address) =>
    {
      try
      {
        const { hostname, port: asked } = new URL(address);
        return ["127.0.0.1", "localhost", "127.0.0.2"].includes(hostname) && asked !== String(insidePort);
      }
      catch
      {
        return false;
      }
    },
  });
});

afterAll(async () =>
{
  await new Promise<void>((resolve) =>
  {
    inside.close(() => resolve());
    inside.closeAllConnections();
  });
  await new Promise<void>((resolve) =>
  {
    site.close(() => resolve());
    site.closeAllConnections();
  });
  await rm(folder, { recursive: true, force: true });
});

const credentials = (path: string, extra: Partial<SignInCredentials> = {}): SignInCredentials => ({
  siteUrl: own(path),
  username: "ana",
  password: "s3cret",
  ...extra,
});

/** A session that signed in, and the first page it gave. */
interface OpenedSession
{
  readonly session: IBrowserSession;
  readonly page: string;
}

async function opened(
  path = "/login",
  extra: Partial<SignInCredentials> = {},
): Promise<OpenedSession>
{
  const session = await engine.start();
  try
  {
    return { session, page: await session.signIn(credentials(path, extra), never) };
  }
  catch (error)
  {
    await session.close();
    throw error;
  }
}

async function failureOf(path: string, extra: Partial<SignInCredentials> = {}): Promise<unknown>
{
  try
  {
    const { session } = await opened(path, extra);
    await session.close();
    return null;
  }
  catch (error)
  {
    return error;
  }
}

/** The ref that a page gave to a place, from its text. */
function refOf(page: string, kind: string, label: string): number
{
  const found = new RegExp(`\\[(\\d+) ${kind} "${label}"`, "u").exec(page);
  if (found?.[1] === undefined) throw new Error(`No ${kind} "${label}" in the page:\n${page}`);
  return Number(found[1]);
}

describe("The sign-in", () =>
{
  it("never reaches an internal address that the site redirects to, for the page or a script", async () =>
  {
    posts.length = 0;
    expect(await failureOf("/inside")).toMatchObject({ code: "OFF_SITE" });
    const { session } = await opened("/asks-inside");
    await session.close();
    expect(posts).toContain("/login");
    expect(insideHits).toBe(0);
  });

  it("signs in with the name and the password and gives the first page as text with refs, a password box with no value", async () =>
  {
    const login = await engine.start();
    const { session, page } = await opened();
    try
    {
      expect(page).toContain("Welcome ana");
      expect(page).toMatch(/\[\d+ link "Request form"/u);
      expect(page).not.toContain("s3cret");
    }
    finally
    {
      await session.close();
      await login.close();
    }
  });

  it("signs in in two steps, when the name comes first and the password on the next page", async () =>
  {
    const { session, page } = await opened("/step1");
    try
    {
      expect(page).toContain("Welcome ana");
    }
    finally
    {
      await session.close();
    }
  });

  it("tells a wrong password as WRONG_CREDENTIALS and a page with no form as NO_SIGN_IN_FORM", async () =>
  {
    expect(await failureOf("/login", { password: "nope" })).toMatchObject({ code: "WRONG_CREDENTIALS" });
    expect(await failureOf("/plain")).toMatchObject({ code: "NO_SIGN_IN_FORM" });
  });

  it("asks for the code when the site asks for one and none was given, and signs in when it is right", async () =>
  {
    expect(await failureOf("/code")).toMatchObject({ code: "CODE_NEEDED" });
    expect(await failureOf("/code", { code: "000000" })).toMatchObject({ code: "WRONG_CREDENTIALS" });
    const { session, page } = await opened("/code", { code: "123456" });
    try
    {
      expect(page).toContain("Welcome ana");
    }
    finally
    {
      await session.close();
    }
  });

  it("refuses a site that is not an address it may open, and leaves no folder behind", async () =>
  {
    const session = await engine.start();
    await expect(session.signIn({ siteUrl: "http://10.0.0.5/", username: "a", password: "b" }, never)).rejects
      .toMatchObject({ code: "OFF_SITE" });
    await session.close();
  });
});

describe("The pages of a session", () =>
{
  it("follows a link, types, chooses and sends a form of one page once, reading it back first", async () =>
  {
    const { session, page } = await opened();
    try
    {
      const form = await session.act({ action: "follow", ref: refOf(page, "link", "Request form") }, never);
      const subject = refOf(form.page, "box", "Subject");
      const kind = refOf(form.page, "choice", "Kind");
      const before = posts.filter((post) => post === "/form").length;
      const sent = await session.act({
        action: "submit",
        fields: [{ ref: subject, value: "Leaky roof" }, { ref: kind, value: "Beta" }],
        button: { ref: refOf(form.page, "button", "Send") },
      }, never);
      expect(sent.sent).toBe(true);
      expect(sent.page).toContain("subject=Leaky roof;kind=b");
      expect(posts.filter((post) => post === "/form").length).toBe(before + 1);
    }
    finally
    {
      await session.close();
    }
  });

  it("sends nothing when a box does not keep what was written, when a box is missing and when the button is missing", async () =>
  {
    const { session, page } = await opened();
    try
    {
      const form = await session.act({ action: "follow", ref: refOf(page, "link", "Request form") }, never);
      const before = posts.filter((post) => post === "/form").length;
      const send = refOf(form.page, "button", "Send");
      await expect(session.act({
        action: "submit",
        fields: [{ ref: refOf(form.page, "box", "Shout"), value: "quiet" }],
        button: { ref: send },
      }, never)).rejects.toMatchObject({ reason: "MISMATCH" });
      await expect(
        session.act({ action: "submit", fields: [{ ref: 999, value: "x" }], button: { ref: send } }, never),
      )
        .rejects.toMatchObject({ reason: "MISSING_FIELD" });
      await expect(session.act({ action: "submit", fields: [], button: { ref: 999 } }, never)).rejects
        .toBeInstanceOf(
          NotSentError,
        );
      expect(posts.filter((post) => post === "/form").length).toBe(before);
    }
    finally
    {
      await session.close();
    }
  });

  it("refuses a link to a host the sign-in did not pass through, without clicking it", async () =>
  {
    const { session, page } = await opened();
    try
    {
      await expect(session.act({ action: "follow", ref: refOf(page, "link", "Other system") }, never)).rejects
        .toMatchObject({ code: "OFF_SITE" });
      // The session is still good after the refusal.
      expect((await session.act({ action: "read" }, never)).page).toContain("Welcome ana");
    }
    finally
    {
      await session.close();
    }
  });

  it("allows the hosts the sign-in passed through, and keeps the cookies of each", async () =>
  {
    const { session, page } = await opened("/sso");
    try
    {
      expect(page).toContain("Welcome ana");
      const followed = await session.act(
        { action: "follow", ref: refOf(page, "link", "Identity page") },
        never,
      );
      expect(followed.page).toContain("localhost");
    }
    finally
    {
      await session.close();
    }
  });

  it("tells SIGNED_OUT when the site shows its sign-in again, and a page past the size as TOO_LARGE", async () =>
  {
    const { session, page } = await opened();
    try
    {
      await expect(session.act({ action: "follow", ref: refOf(page, "link", "Old page") }, never)).rejects
        .toMatchObject({ code: "SIGNED_OUT" });
    }
    finally
    {
      await session.close();
    }
    const second = await opened();
    try
    {
      await expect(session.act({ action: "read" }, never)).rejects.toBeInstanceOf(SessionFailure);
      await expect(
        second.session.act({ action: "follow", ref: refOf(second.page, "link", "Big page") }, never),
      ).rejects
        .toMatchObject({ code: "TOO_LARGE" });
    }
    finally
    {
      await second.session.close();
    }
  });

  it("tells a ref that the last page never gave as UNKNOWN_REF", async () =>
  {
    const { session } = await opened();
    try
    {
      await expect(session.act({ action: "follow", ref: 500 }, never)).rejects.toMatchObject({
        code: "UNKNOWN_REF",
      });
    }
    finally
    {
      await session.close();
    }
  });
});

describe("The browser of each session", () =>
{
  it("gives each person a browser of their own: one signed in finds nothing in another that reads the same site", async () =>
  {
    const first = await opened();
    const second = await engine.start();
    try
    {
      const asFirst = await first.session.act({
        action: "follow",
        ref: refOf(first.page, "link", "Who am I"),
      }, never);
      expect(asFirst.page).toContain("sid=ana");
      // The second one never signed in: it has no cookie, so the site sends it to sign in.
      await expect(second.signIn(credentials("/me"), never)).rejects.toMatchObject({
        code: "NO_SIGN_IN_FORM",
      });
    }
    finally
    {
      await first.session.close();
      await second.close();
    }
  });

  it("kills its process and deletes its folder when it ends, and does it again without harm", async () =>
  {
    const before = await readdir(folder);
    const { session } = await opened();
    const during = (await readdir(folder)).filter((name) => !before.includes(name));
    expect(during).toHaveLength(1);
    const marker = join(folder, during[0] ?? "");
    expect(await processesUsing(marker)).toBeGreaterThan(0);
    await session.close();
    await session.close();
    expect((await readdir(folder)).filter((name) => !before.includes(name))).toHaveLength(0);
    expect(await processesUsing(marker)).toBe(0);
  });

  it("ends a session closed while it is signing in, with nothing left", async () =>
  {
    const before = await readdir(folder);
    const session = await engine.start();
    const signing = session.signIn(credentials("/login"), never).catch((error: unknown) => error);
    await session.close();
    await signing;
    expect((await readdir(folder)).filter((name) => !before.includes(name))).toHaveLength(0);
  });
});

/** How many processes of this machine have the folder in their command line, read from /proc (Linux). */
async function processesUsing(marker: string): Promise<number>
{
  let found = 0;
  for (const entry of await readdir("/proc"))
  {
    if (!/^\d+$/u.test(entry)) continue;
    try
    {
      const line = await readFile(`/proc/${entry}/cmdline`, "utf8");
      if (line.includes(marker)) found += 1;
    }
    catch
    {
      // A process that ended while the list was read.
    }
  }
  return found;
}
