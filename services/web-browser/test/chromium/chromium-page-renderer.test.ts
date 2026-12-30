import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PageRefusedError } from "../../src/domain/page-renderer.ts";
import { ChromiumPageRenderer } from "../../src/infrastructure/browser/chromium-page-renderer.ts";

/** The pages of a made-up site, drawn by scripts the way the sites that need a browser are. */
const hits: string[] = [];
let site: Server;
let upgrades = 0;
let origin = "";
let renderer: ChromiumPageRenderer;
const sandbox = process.env["WEB_BROWSER_SANDBOX"] !== "off";

function page(response: ServerResponse, body: string, headers: Record<string, string> = {}): void
{
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
  response.end(body);
}

function route(request: IncomingMessage, response: ServerResponse): void
{
  const path = new URL(request.url ?? "/", "http://site.test").pathname;
  hits.push(path);
  if (path === "/empty")
  {
    page(
      response,
      `<html><head><title>City hall</title><style>.x{color:red}</style></head><body><div id="app"></div><noscript>Turn on JavaScript</noscript>
<script>setTimeout(function(){document.getElementById("app").innerHTML='<h1>Opening hours</h1><a href="/b">Office B</a><p>We open from Tuesday to Sunday.</p><img src="/logo.png">'},200)</script></body></html>`,
    );
  }
  else if (path === "/plain") page(response, "<html><body><p>Plain text</p></body></html>");
  else if (path === "/cookie-set")
  {
    page(response, "<html><body>ok<script>document.cookie='session=abc; path=/'</script></body></html>", {
      "set-cookie": "visit=1; Path=/",
    });
  }
  else if (path === "/cookie-read")
  {
    page(
      response,
      `<html><body><p id="c"></p><script>document.getElementById("c").textContent="cookies:"+document.cookie</script></body></html>`,
    );
  }
  else if (path === "/large") page(response, `<html><body>${"a".repeat(6 * 1024 * 1024)}</body></html>`);
  else if (path === "/large-only-in-script")
  {
    page(response, `<html><body>ok<script>var x="${"a".repeat(6 * 1024 * 1024)}"</script></body></html>`);
  }
  else if (path === "/pdf")
  {
    response.writeHead(200, { "content-type": "application/pdf" });
    response.end("%PDF-1.7");
  }
  else if (path === "/download")
  {
    response.writeHead(200, {
      "content-type": "text/html",
      "content-disposition": "attachment; filename=x.html",
    });
    response.end("<html><body>download</body></html>");
  }
  else if (path === "/404")
  {
    response.writeHead(404, { "content-type": "text/html" });
    response.end("<html><body>Does not exist</body></html>");
  }
  else if (path === "/dialog")
  {
    page(
      response,
      "<html><body><script>alert('hi');confirm('x');document.body.textContent='after the dialog'</script></body></html>",
    );
  }
  else if (path === "/popup")
  {
    page(response, "<html><body>main<script>window.open('/plain')</script></body></html>");
  }
  else if (path === "/internal")
  {
    page(
      response,
      `<html><body><p id="r">waiting</p><script>
Promise.allSettled(["http://10.0.0.5/","http://169.254.169.254/latest/meta-data/","http://192.168.0.1/","http://localhost:9/"].map(function(u){return fetch(u,{mode:"no-cors"}).then(function(){return "reached"},function(){return "blocked"})})).then(function(r){document.getElementById("r").textContent=r.map(function(x){return x.value}).join(",")})
</script></body></html>`,
    );
  }
  else if (path === "/redirect")
  {
    response.writeHead(302, { location: "http://10.0.0.5/" });
    response.end();
  }
  else if (path === "/chatty")
  {
    page(
      response,
      `<html><body>chatty page<script>setInterval(function(){fetch("/tick?"+Date.now())},50)</script></body></html>`,
    );
  }
  else if (path === "/tick") page(response, "tick");
  else if (path === "/socket")
  {
    page(
      response,
      `<html><body><p id="s">trying</p><script>var s=new WebSocket("ws://"+location.host+"/ws");s.onopen=function(){document.getElementById("s").textContent="open"};s.onclose=function(){document.getElementById("s").textContent="closed"}</script></body></html>`,
    );
  }
  else if (path === "/slow")
  {
    setTimeout(() => page(response, "<html><body>late</body></html>"), 5000);
  }
  else
  {
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("no");
  }
}

beforeAll(async () =>
{
  site = createServer(route);
  site.on("upgrade", (_request, socket) =>
  {
    upgrades += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  if (address === null || typeof address === "string") throw new Error("The site has no port");
  origin = `http://127.0.0.1:${String(address.port)}`;
  // The made-up site is on this machine, so only it is let through; every other internal address is refused as in production.
  renderer = new ChromiumPageRenderer({
    sandbox,
    allowRequest: (request) =>
    {
      try
      {
        const url = new URL(request);
        if (url.origin === origin) return true;
        return !/^(10\.|127\.|169\.254\.|192\.168\.|localhost)/u.test(url.hostname)
          && url.protocol !== "file:";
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
  await renderer.close();
  await new Promise<void>((resolve) =>
  {
    site.close(() => resolve());
    site.closeAllConnections();
  });
});

const limits = { timeoutMs: 8000, maxBytes: 5 * 1024 * 1024 };
const never = new AbortController().signal;

describe("The Chromium engine", () =>
{
  it("gives a page that draws its content by script, with its link, and without script, style, noscript or images", async () =>
  {
    const result = await renderer.render(`${origin}/empty`, limits, never);
    expect(result).toMatchObject({ finalAddress: `${origin}/empty`, httpStatus: 200 });
    expect(result.contentType).toContain("text/html");
    expect(result.html).toContain("We open from Tuesday to Sunday");
    expect(result.html).toContain("href=\"/b\"");
    expect(result.html).not.toMatch(/<script|<style|<noscript/u);
    expect(hits).not.toContain("/logo.png");
  });

  it("gives a page that already has its text, and the status of the site when it is an error", async () =>
  {
    expect((await renderer.render(`${origin}/plain`, limits, never)).html).toContain("Plain text");
    expect(await renderer.render(`${origin}/404`, limits, never)).toMatchObject({ httpStatus: 404 });
  });

  it("opens each page clean: nothing from the page before", async () =>
  {
    await renderer.render(`${origin}/cookie-set`, limits, never);
    const second = await renderer.render(`${origin}/cookie-read`, limits, never);
    expect(second.html).toContain("cookies:<");
    expect(second.html).not.toContain("session");
    expect(second.html).not.toContain("visit");
  });

  it("refuses a page over the limit, counted without its scripts and styles, and not one that is large only in script", async () =>
  {
    await expect(renderer.render(`${origin}/large`, limits, never)).rejects.toMatchObject({
      code: "TOO_LARGE",
    });
    expect((await renderer.render(`${origin}/large-only-in-script`, limits, never)).html).toContain("ok");
  });

  it("does not give what is not a web page, and refuses a download", async () =>
  {
    await expect(renderer.render(`${origin}/pdf`, limits, never)).rejects.toMatchObject({
      code: "NOT_A_PAGE",
    });
    await expect(renderer.render(`${origin}/download`, limits, never)).rejects.toMatchObject({
      code: "NOT_A_PAGE",
    });
  });

  it("dismisses dialogs and closes popups, and still gives the page", async () =>
  {
    expect((await renderer.render(`${origin}/dialog`, limits, never)).html).toContain("after the dialog");
    expect((await renderer.render(`${origin}/popup`, limits, never)).html).toContain("main");
  });

  it("stops a page that is too slow at the time of its lane", async () =>
  {
    await expect(renderer.render(`${origin}/slow`, { ...limits, timeoutMs: 1000 }, never)).rejects
      .toMatchObject({
        code: "TIMEOUT",
        message: "The page did not load in time",
      });
  });

  it("does not let the page reach an internal address, by script or by redirect", async () =>
  {
    const result = await renderer.render(`${origin}/internal`, limits, never);
    expect(result.html).toContain("blocked,blocked,blocked,blocked");
    expect(result.html).not.toContain("reached");
    await expect(renderer.render(`${origin}/redirect`, limits, never)).rejects.toMatchObject({
      code: "NOT_PUBLIC",
    });
  });

  it("holds a place no longer than the time of its lane, even when the page keeps the network busy", async () =>
  {
    const started = Date.now();
    const result = await renderer.render(`${origin}/chatty`, { ...limits, timeoutMs: 2000 }, never);
    expect(result.html).toContain("chatty page");
    expect(Date.now() - started).toBeLessThan(2250);
  });

  it("does not let a page open a WebSocket", async () =>
  {
    const result = await renderer.render(`${origin}/socket`, limits, never);
    expect(result.html).toContain("closed");
    expect(upgrades).toBe(0);
  });

  it("stops the page when whoever asked goes away, and gives the engine back for the next page", async () =>
  {
    const gone = new AbortController();
    const slow = renderer.render(`${origin}/slow`, { ...limits, timeoutMs: 8000 }, gone.signal);
    setTimeout(() => gone.abort(), 300);
    await expect(slow).rejects.toBeInstanceOf(PageRefusedError);
    expect((await renderer.render(`${origin}/plain`, limits, never)).html).toContain("Plain text");
  });
});
