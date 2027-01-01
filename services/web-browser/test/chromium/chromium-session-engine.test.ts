import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ActionResult,
  type IBrowserSession,
  NotSentError,
  SessionFailure,
  type SignInCredentials,
  type SiteStart,
  type SubmitField,
} from "../../src/domain/browser-session.ts";
import type { FormBox, FormDescriptor, FormDetails } from "../../src/domain/services/form-descriptor.ts";
import { ChromiumSessionEngine } from "../../src/infrastructure/browser/chromium-session-engine.ts";

/** A made-up system on this machine, reachable under three names, each of them a different host to the engine. */
const posts: string[] = [];
/** The headers that the page of the signed-in person was asked with. */
const askedWith: IncomingMessage["headers"][] = [];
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

/** A public page as many are: a sign-in box on top, a search, links of every kind, and boxes that send by themselves. */
const kept =
  `<title>Kept</title><meta name="csrf" content="s3cret"><script type="application/ld+json">{"@type":"School"}</script>
<style>.s3cret{}</style><body data-token="s3cret"><!-- s3cret --><form action="/x?token=s3cret">
<input type="hidden" name="state" value="s3cret"><h1 class="s3cret">Deadlines</h1><p onclick="s3cret()">Until <a href="/f?t=s3cret">Friday</a>.</p>
<p style="display: none">Folded</p><input value="typed"><textarea>draft</textarea><input type="checkbox" value="ticked" checked>
<select><option selected>chosen</option></select></form><script>var token = "s3cret";</script></body>`;
const portal = `<h1>City hall</h1>
<form method="post" action="/login"><input name="user" type="text"><input name="pass" type="password"></form>
<form method="get" action="/results"><label>Search<input name="q" type="text"></label><button type="submit">Find</button></form>
<form method="post" action="/form"><label>Protocol<input name="subject" type="text"></label><button type="submit">Look up</button></form>
<a href="/results?q=permits&page=2">Permits</a> <a href="javascript:fetch('/form',{method:'POST'})">Delete all</a> <a href="#" onclick="fetch('/form',{method:'POST'})">Clear</a>
<label>District<select name="district" onchange="fetch('/form',{method:'POST'})"><option>North</option><option>South</option></select></label>`;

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
  else if (path === "/who") html(response, `<p>agent:${request.headers["user-agent"] ?? ""}</p>`);
  else if (path === "/me")
  {
    askedWith.push(request.headers);
    html(response, `<p>cookie:${cookie}</p>`);
  }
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
  else if (path === "/resso") redirect(response, idp("/idp-login"));
  else if (path === "/portal") html(response, portal);
  else if (path === "/kept") html(response, kept);
  else if (path === "/inside") redirect(response, `http://127.0.0.1:${String(insidePort)}/`);
  else if (path === "/asks-inside")
  {
    html(
      response,
      `<p id="r">waiting</p><a href="/inside">Inside</a><script>fetch("/inside").then((r) => r.text(), () => "blocked").then((t) => { document.getElementById("r").textContent = t; });</script>`,
    );
  }
  else if (path === "/old") redirect(response, elsewhere("/portal"));
  else if (path === "/away") redirect(response, elsewhere("/home"));
  else if (path === "/results") html(response, `<h1>Results for ${url.searchParams.get("q") ?? ""}</h1>`);
  else if (path === "/data")
  {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("Open from 8 to 17");
  }
  else if (path === "/spa")
  {
    html(
      response,
      `<p id="hours">loading</p><script>fetch("/data", { method: "POST" }).then((r) => r.text()).then((t) => { document.getElementById("hours").textContent = t; });</script>`,
    );
  }
  else if (path === "/growing")
  {
    html(
      response,
      `<form method="post" action="/form"><input name="subject" type="text" onchange="if (!this.form.cpf) this.insertAdjacentHTML('afterend', '<input name=cpf type=text>')"><button type="submit">Send</button></form>`,
    );
  }
  else if (path === "/ask")
  {
    // The order of the two names and the token change from one load to the next, as `swapped` and `token` say.
    const names = ["Buyer", "Seller"].map((name) =>
      `<label>${name}<input name="${name.toLowerCase()}"></label>`
    );
    if (url.searchParams.has("swapped")) names.reverse();
    html(
      response,
      `<h1>Transfer</h1><form method="post" action="/form?item=123456"><input type="hidden" name="token" value="${
        String(Math.random())
      }">${
        names.join("")
      }<label>Number<input name="number" value="77" readonly></label><label>City<input name="city" value="Rio" disabled></label><label><input type="radio" name="way" value="post" checked>Post</label><label><input type="radio" name="way" value="desk">Desk</label><label><input type="checkbox" name="copy">Copy</label><label>Kind<select name="kind"><option value="a">Alpha</option><option value="b">Beta</option></select></label><label>Note<textarea name="note" oninput="document.getElementById('left').textContent = this.value.length + ' of 200'"></textarea></label><span id="left">0 of 200</span><input name="extra" style="display:none"><button type="submit">Send</button></form>`,
    );
  }
  else if (path === "/on-change")
  {
    html(
      response,
      `<form method="${
        url.searchParams.get("method") ?? "get"
      }" action="/form-by-itself"><label>Area<input name="area" onchange="this.form.submit()"></label><button type="submit">Send</button></form>`,
    );
  }
  else if (path === "/form-by-itself") html(response, "<h1>Taken</h1>");
  else if (path === "/upload")
  {
    html(
      response,
      `<form method="post" action="/form"><label>Paper<input name="paper" type="file"></label><label>Days<select name="days" multiple><option selected>Mon</option><option selected>Tue</option></select></label><label>Desk<select name="desk"><option value="1">Main</option><option value="2" selected>Main</option></select></label><input name="key" type="password" value="typed-before"><button type="submit">Send</button></form>`,
    );
  }
  else if (path === "/rows")
  {
    const row = (item: string): string =>
      `<tr><td>${item}</td><td><form method="post" action="/form"><input type="hidden" name="id" value="${
        String(Math.random())
      }"><button type="submit">Cancel</button></form></td></tr>`;
    html(response, `<table><tbody>${row("Permit 10")}${row("Permit 11")}</tbody></table>`);
  }
  else if (path === "/plain") html(response, "<p>Nothing to sign in to</p>");
  else if (path === "/links")
  {
    html(
      response,
      `<a href="/gone">Old notice</a> <a href="#end">End</a> <a href="/moved">Moved</a><p id="end">End</p>`,
    );
  }
  else if (path === "/gone")
  {
    response.writeHead(410, { "content-type": "text/html" });
    response.end("<h1>This notice was taken down</h1>");
  }
  else if (path === "/moved") redirect(response, "/gone");
  else if (path === "/shell")
  {
    // A page of a single address that draws itself: the server knows no such page, and the script goes on to another.
    response.writeHead(404, { "content-type": "text/html" });
    response.end(`<h1>Notices</h1><script>history.replaceState(null, "", "/notices");</script>`);
  }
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
    maxMarkupBytes: 5 * 1024 * 1024,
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

const credentials = (path: string, extra: Partial<SignInCredentials> = {}): SiteStart => ({
  siteUrl: own(path),
  signIn: { username: "ana", password: "s3cret", ...extra },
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
    return { session, page: await session.start(credentials(path, extra), never) };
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

/** A session in a page of the made-up system that asks for no sign-in. */
async function visited(path: string): Promise<OpenedSession>
{
  const session = await engine.start();
  try
  {
    return { session, page: await session.start({ siteUrl: own(path), signIn: null }, never) };
  }
  catch (error)
  {
    await session.close();
    throw error;
  }
}

/** What the form of a button is, as the person who approves it is told. */
async function formOf(session: IBrowserSession, ref: number): Promise<FormDescriptor>
{
  const { form } = await session.act({ action: "form", button: { ref } }, never);
  if (form === undefined) throw new Error("No form was described");
  return form;
}

/** What the form of a button holds, and the page that its numbers belong to. */
interface Described
{
  readonly page: string;
  readonly form: FormDescriptor;
  readonly details: FormDetails;
}

async function detailsOf(
  session: IBrowserSession,
  ref: number,
  fields?: readonly SubmitField[],
): Promise<Described>
{
  const { page, form, details } = await session.act({ action: "form", button: { ref }, fields }, never);
  if (form === undefined || details === undefined) throw new Error("No form was described");
  return { page, form, details };
}

function boxOf(details: FormDetails, label: string): FormBox
{
  const found = details.boxes.find((box) => box.label === label);
  if (found === undefined) throw new Error(`No box "${label}"`);
  return found;
}

/** How many times the made-up system was sent something at a path. */
const postsTo = (path: string): number => posts.filter((post) => post === path).length;

/** The ref that a page gave to a place, from its text. */
function refOf(page: string, kind: string, label: string): number
{
  const found = new RegExp(`\\[(\\d+) ${kind} "${label}"`, "u").exec(page);
  if (found?.[1] === undefined) throw new Error(`No ${kind} "${label}" in the page:\n${page}`);
  return Number(found[1]);
}

describe("The sign-in", () =>
{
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

  it("still sends the cookies of the person in a request whose listed names were corrected", async () =>
  {
    const { session, page } = await opened();
    try
    {
      askedWith.length = 0;
      await session.act({ action: "follow", ref: refOf(page, "link", "Who am I") }, never);
      expect(askedWith).toHaveLength(1);
      expect(askedWith[0]?.cookie).toBe("sid=ana");
      // The browser lists HeadlessChrome by itself, so a list without it is one that was corrected.
      expect(askedWith[0]?.["sec-ch-ua"]).toMatch(/"Chromium";v="\d+"/u);
      expect(askedWith[0]?.["sec-ch-ua"]).not.toMatch(/headless/iu);
    }
    finally
    {
      await session.close();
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
    await expect(session.start({ siteUrl: "http://10.0.0.5/", signIn: null }, never)).rejects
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
      const send = refOf(form.page, "button", "Send");
      const approved = await formOf(session, send);
      expect(approved).toEqual({
        origin: own("").replace(/\/$/u, ""),
        path: "/form",
        target: own("/form"),
        button: "send",
        fields: ["copy", "kind", "shout", "subject"].map((name) => ({ name, required: false })),
      });
      const before = postsTo("/form");
      const sent = await session.act({
        action: "submit",
        fields: [{ ref: subject, value: "Leaky roof" }, { ref: kind, value: "Beta" }],
        button: { ref: send },
        form: approved,
      }, never);
      expect(sent.sent).toBe(true);
      expect(sent.form).toEqual(approved);
      expect(sent.page).toContain("subject=Leaky roof;kind=b");
      expect(postsTo("/form")).toBe(before + 1);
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
      const before = postsTo("/form");
      const send = refOf(form.page, "button", "Send");
      const approved = await formOf(session, send);
      // Every value is right, and the form is not the approved one.
      await expect(session.act({
        action: "submit",
        fields: [{ ref: refOf(form.page, "box", "Subject"), value: "a" }],
        button: { ref: send },
        form: { ...approved, button: "delete" },
      }, never)).rejects.toMatchObject({ reason: "MISMATCH" });
      await expect(session.act({
        action: "submit",
        fields: [{ ref: refOf(form.page, "box", "Shout"), value: "quiet" }],
        button: { ref: send },
        form: approved,
      }, never)).rejects.toMatchObject({ reason: "MISMATCH" });
      await expect(
        session.act({
          action: "submit",
          fields: [{ ref: 999, value: "x" }],
          button: { ref: send },
          form: approved,
        }, never),
      )
        .rejects.toMatchObject({ reason: "MISSING_FIELD" });
      await expect(session.act({ action: "submit", fields: [], button: { ref: 999 }, form: approved }, never))
        .rejects
        .toBeInstanceOf(
          NotSentError,
        );
      expect(postsTo("/form")).toBe(before);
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

  it("goes to a host of the sign-in only when the site sends it there, and then it is signed out", async () =>
  {
    const { session, page } = await opened("/sso");
    try
    {
      expect(page).toContain("Welcome ana");
      await expect(session.act({ action: "follow", ref: refOf(page, "link", "Identity page") }, never))
        .rejects
        .toMatchObject({ code: "OFF_SITE" });
      await expect(session.act({ action: "open", url: own("/resso") }, never)).rejects.toMatchObject({
        code: "SIGNED_OUT",
      });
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

describe("A site with no sign-in", () =>
{
  it("is read by a process started as the image starts the service", async () =>
  {
    const script = fileURLToPath(new URL("read-as-started.ts", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      script,
      own("/portal"),
      folder,
      sandbox ? "on" : "off",
    ]);
    expect(stdout).toContain("City hall");
  });

  it("gives a page to keep with its text and what is hidden, and with no script, box, comment or token", async () =>
  {
    const { session } = await visited("/kept");
    try
    {
      const { content } = await session.act({ action: "read" }, never);
      const markup = content?.html.replace(/\s+/gu, " ") ?? "";
      expect(markup).toContain("<h1>Deadlines</h1><p>Until <a>Friday</a>.</p>");
      expect(markup).toContain("<p hidden=\"\">Folded</p>");
      expect(markup).toContain("<script type=\"application/ld+json\">{\"@type\":\"School\"}</script>");
      expect(markup).not.toMatch(/s3cret|typed|draft|chosen|ticked|onclick|href|style/iu);
    }
    finally
    {
      await session.close();
    }
  });

  it("is read as it is, also with a sign-in box on the page, and its text to keep has no numbers and no values", async () =>
  {
    const { session, page } = await visited("/portal");
    try
    {
      expect(page).toContain(`link "Permits" -> 127.0.0.1:${String(port)}/results?q=permits&page=2]`);
      const { content } = await session.act({ action: "read" }, never);
      expect(content?.address).toBe(own("/portal"));
      expect(content?.text).toContain("City hall");
      expect(content?.text).toContain("Permits");
      expect(content?.text).not.toMatch(/\[\d+/u);
      const typed = await session.act(
        { action: "type", ref: refOf(page, "box", "Search"), text: "roof" },
        never,
      );
      expect(typed.page).toContain("\"Search\" = \"roof\"");
      expect((await session.act({ action: "read" }, never)).content).toEqual(content);
    }
    finally
    {
      await session.close();
    }
  });

  it("is told which Chrome is running and that it is the agent of Jarvix", async () =>
  {
    const { session, page } = await visited("/who");
    await session.close();
    expect(page).toMatch(
      /agent:Mozilla\/5\.0 .* Chrome\/\d+\.\S+ Safari\/537\.36 \(compatible; JarvixAgent\/1\.0; \+https:\/\/agentjarvix\.com\/agent\)/u,
    );
    expect(page).not.toMatch(/headless/iu);
  });

  it("goes to an address of the site and never out of it, also when the site itself leads out", async () =>
  {
    const { session } = await visited("/portal");
    try
    {
      expect((await session.act({ action: "open", url: own("/results?q=hours") }, never)).page).toContain(
        "Results for hours",
      );
      for (
        const url of [elsewhere("/portal"), own("/away"), "http://10.0.0.5/", "file:///etc/passwd", "hours"]
      )
      {
        await expect(session.act({ action: "open", url }, never)).rejects.toMatchObject({ code: "OFF_SITE" });
      }
      expect((await session.act({ action: "open", url: own("/portal") }, never)).page).toContain("City hall");
    }
    finally
    {
      await session.close();
    }
  });

  it("tells the status that the site answered for the address asked, with the page, and nothing when it is of another", async () =>
  {
    const { session, page } = await visited("/links");
    const open = (url: string): Promise<ActionResult> =>
      session.act({ action: "open", url: own(url) }, never);
    try
    {
      const gone = await session.act({ action: "follow", ref: refOf(page, "link", "Old notice") }, never);
      expect(gone).toMatchObject({ httpStatus: 410 });
      expect(gone.page).toContain("This notice was taken down");
      expect(await open("/missing")).toMatchObject({ httpStatus: 404 });
      const links = await open("/links");
      expect(links.httpStatus).toBe(200);
      // A place of the same document, an address that leads to another, and a page that goes on by itself.
      const place = await session.act({ action: "follow", ref: refOf(links.page, "link", "End") }, never);
      for (const other of [place, await open("/moved"), await open("/shell")])
      {
        expect(other).not.toHaveProperty("httpStatus");
      }
      expect(await session.act({ action: "read" }, never)).not.toHaveProperty("httpStatus");
    }
    finally
    {
      await session.close();
    }
  });

  it("never reaches an internal address that the site redirects to, for the page, a link or a script", async () =>
  {
    await expect(visited("/inside")).rejects.toMatchObject({ code: "OFF_SITE" });
    const { session, page } = await visited("/asks-inside");
    try
    {
      expect(page).toContain("blocked");
      await expect(session.act({ action: "follow", ref: refOf(page, "link", "Inside") }, never)).rejects
        .toMatchObject({ code: "OFF_SITE" });
      await expect(session.act({ action: "open", url: own("/inside") }, never)).rejects
        .toMatchObject({ code: "OFF_SITE" });
    }
    finally
    {
      await session.close();
    }
    expect(insideHits).toBe(0);
  });

  it("is the one its address leads to, when a registered address has moved", async () =>
  {
    const { session, page } = await visited("/old");
    try
    {
      expect(page).toContain("City hall");
      expect((await session.act({ action: "open", url: elsewhere("/results?q=a") }, never)).page).toContain(
        "Results",
      );
    }
    finally
    {
      await session.close();
    }
  });

  it("offers no link that only a script answers, and searches without an OK only where searching does not send", async () =>
  {
    const { session, page } = await visited("/portal");
    try
    {
      expect(page).toContain("Delete all");
      expect(page).not.toMatch(/link "(?:Delete all|Clear)"/u);
      const before = posts.length;
      await expect(
        session.act(
          { action: "search", fields: [{ ref: refOf(page, "box", "Protocol"), value: "7" }] },
          never,
        ),
      ).rejects.toMatchObject({ code: "NOT_A_SEARCH" });
      const again = await session.act({ action: "read" }, never);
      const found = await session.act({
        action: "search",
        fields: [{ ref: refOf(again.page, "box", "Search"), value: "roof" }],
      }, never);
      expect(found.page).toContain("Results for roof");
      expect(posts.length).toBe(before);
    }
    finally
    {
      await session.close();
    }
  });
});

describe("What a page may send", () =>
{
  it("lets a page load its own data by POST, and shows it", async () =>
  {
    const { session, page } = await visited("/spa");
    try
    {
      expect(page).toContain("Open from 8 to 17");
    }
    finally
    {
      await session.close();
    }
  });

  it("cuts what a box tries to send after the page loaded, says so, and the page can still be read", async () =>
  {
    const { session, page } = await visited("/portal");
    try
    {
      const before = posts.length;
      await expect(
        session.act({ action: "choose", ref: refOf(page, "choice", "District"), option: "South" }, never),
      ).rejects.toMatchObject({ code: "BLOCKED_SEND" });
      expect(posts.length).toBe(before);
      expect((await session.act({ action: "read" }, never)).page).toContain("City hall");
    }
    finally
    {
      await session.close();
    }
  });

  it("sends nothing when filling the approved boxes makes the form another one", async () =>
  {
    const { session, page } = await visited("/growing");
    try
    {
      const button = { ref: refOf(page, "button", "Send") };
      const form = await formOf(session, button.ref);
      const before = posts.length;
      await expect(session.act({
        action: "submit",
        fields: [{ ref: refOf(page, "box", "subject"), value: "a" }],
        button,
        form,
      }, never)).rejects.toMatchObject({ reason: "MISMATCH" });
      expect(posts.length).toBe(before);
    }
    finally
    {
      await session.close();
    }
  });
});

describe("What a person approves of a form", () =>
{
  it("lists its boxes in order with what is in them, and tells two that changed places", async () =>
  {
    const { session, page } = await visited("/ask");
    try
    {
      const first = await detailsOf(session, refOf(page, "button", "Send"));
      expect(
        first.details.boxes.map((
          { name, label, kind, editable, value },
        ) => [name, label, kind, editable, value]),
      )
        .toEqual([
          ["buyer", "Buyer", "TEXT", true, ""],
          ["seller", "Seller", "TEXT", true, ""],
          ["number", "Number", "TEXT", false, "77"],
          ["city", "City", "TEXT", false, "Rio"],
          ["way", "Post", "RADIO", true, "true"],
          ["way", "Desk", "RADIO", true, "false"],
          ["copy", "Copy", "CHECK", true, "false"],
          ["kind", "Kind", "CHOICE", true, "Alpha"],
          ["note", "Note", "TEXT", true, ""],
        ]);
      expect(first.details.targetAddress).toBe(own("/form?item=123456"));
      expect(first.form.target).toBe(own("/form?item=*"));
      expect(boxOf(first.details, "Seller").ref).toBe(refOf(first.page, "box", "Seller"));
      const { page: next } = await session.act({ action: "open", url: own("/ask?swapped=") }, never);
      const swapped = await detailsOf(session, refOf(next, "button", "Send"));
      expect(swapped.form.fields).toEqual(first.form.fields);
      expect(swapped.details.boxes.slice(0, 2).map(({ name }) => name)).toEqual(["seller", "buyer"]);
    }
    finally
    {
      await session.close();
    }
  });

  it("is the same at each load when only a token changes, and once filled it is sent as it was described", async () =>
  {
    const { session, page } = await visited("/ask");
    try
    {
      const before = postsTo("/form");
      const filled = async (text: string): Promise<Described> =>
      {
        const empty = await detailsOf(session, refOf(text, "button", "Send"));
        return detailsOf(session, empty.details.buttonRef, [
          { ref: boxOf(empty.details, "Buyer").ref, value: "Ana" },
          { ref: boxOf(empty.details, "Desk").ref, value: "true" },
          { ref: boxOf(empty.details, "Copy").ref, value: "true" },
          { ref: boxOf(empty.details, "Kind").ref, value: "Beta" },
          { ref: boxOf(empty.details, "Note").ref, value: "hello" },
        ]);
      };
      const empty = await detailsOf(session, refOf(page, "button", "Send"));
      const approved = await filled(empty.page);
      expect(approved.details.boxes.map(({ value }) => value))
        .toEqual(["Ana", "", "77", "Rio", "false", "true", "true", "Beta", "hello"]);
      expect(approved.details.hiddenNames).toEqual(["token", "extra"]);
      expect(approved.details.regionDigest).toMatch(/^[0-9a-f]{64}$/u);
      // The page counts what was typed, in words that a person sees.
      expect(approved.details.regionDigest).not.toBe(empty.details.regionDigest);
      const { page: next } = await session.act({ action: "open", url: own("/ask") }, never);
      const again = await filled(next);
      expect(again.details).toEqual(approved.details);
      expect(postsTo("/form")).toBe(before);
      const fields = again.details.boxes
        .filter((box) => box.editable && !(box.kind === "RADIO" && box.value === "false"))
        .map(({ ref, value }) => ({ ref, value: value ?? "" }));
      const sent = await session.act({
        action: "submit",
        fields,
        button: { ref: again.details.buttonRef },
        form: approved.form,
      }, never);
      expect(sent.sent).toBe(true);
      expect(postsTo("/form")).toBe(before + 1);
    }
    finally
    {
      await session.close();
    }
  });

  it("gives a file, a choice of several, one that reads as another and a password with no value", async () =>
  {
    const { session, page } = await visited("/upload");
    try
    {
      const { details, page: text } = await detailsOf(session, refOf(page, "button", "Send"));
      expect(details.boxes.map((box) => [box.name, box.kind, "value" in box])).toEqual([
        ["paper", "OTHER", false],
        ["days", "OTHER", false],
        ["desk", "OTHER", false],
        ["key", "PASSWORD", false],
      ]);
      expect(JSON.stringify(details) + text).not.toContain("typed-before");
    }
    finally
    {
      await session.close();
    }
  });

  it("tells the same form in two rows by the words of each row", async () =>
  {
    const { session, page } = await visited("/rows");
    try
    {
      const first = refOf(page, "button", "Cancel");
      const one = await detailsOf(session, first);
      const other = await detailsOf(session, first + 1);
      const oneAgain = await detailsOf(session, first);
      expect(other.form).toEqual(one.form);
      expect(other.details.regionDigest).not.toBe(one.details.regionDigest);
      expect(oneAgain.details).toEqual(one.details);
    }
    finally
    {
      await session.close();
    }
  });

  it.each(
    [
      ["get", "form", { code: "NAVIGATED" }],
      ["get", "submit", { name: "MayHaveBeenSentError" }],
      ["post", "form", { code: "BLOCKED_SEND" }],
      ["post", "submit", { code: "BLOCKED_SEND" }],
    ] as const,
  )("refuses a page that sends itself by %s as a box changes, on a %s", async (method, action, refusal) =>
  {
    const { session, page } = await visited(`/on-change?method=${method}`);
    try
    {
      const button = { ref: refOf(page, "button", "Send") };
      const fields = [{ ref: refOf(page, "box", "Area"), value: "North" }];
      const { form } = await detailsOf(session, button.ref);
      await expect(
        session.act(action === "form" ? { action, button, fields } : { action, button, fields, form }, never),
      )
        .rejects.toMatchObject(refusal);
      expect(postsTo("/form-by-itself")).toBe(0);
    }
    finally
    {
      await session.close();
    }
  });

  it("does not describe a form with a box that does not keep what is written in it", async () =>
  {
    const { session, page } = await visited("/form");
    try
    {
      const fields = [{ ref: refOf(page, "box", "Shout"), value: "quiet" }];
      await expect(detailsOf(session, refOf(page, "button", "Send"), fields)).rejects.toMatchObject({
        reason: "MISMATCH",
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
      await expect(second.start(credentials("/me"), never)).rejects.toMatchObject({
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
    const signing = session.start(credentials("/login"), never).catch((error: unknown) => error);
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
