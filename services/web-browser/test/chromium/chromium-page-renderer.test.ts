import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PageRefusedError } from "../../src/domain/page-renderer.ts";
import { ChromiumPageRenderer } from "../../src/infrastructure/browser/chromium-page-renderer.ts";

/** The pages of a made-up site, drawn by scripts the way the sites that need a browser are. */
const hits: string[] = [];
let site: Server;
let inside: Server;
let insidePort = 0;
let insideHits = 0;
let upgrades = 0;
let origin = "";
let renderer: ChromiumPageRenderer;
const sandbox = process.env["WEB_BROWSER_SANDBOX"] !== "off";

/** What the made-up site was told of who reads it, by the page and by its worker. */
const told: IncomingMessage["headers"][] = [];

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
  else if (["/who", "/who-in-a-worker", "/who-in-a-frame"].includes(path))
  {
    told.push(request.headers);
    // The frame comes from another site, so another process of the browser draws it.
    const frame = `http://localhost:${String(request.socket.localPort)}/who-in-a-frame`;
    page(
      response,
      path === "/who"
        ? `<html><body><script>new Worker("/who.js")</script><iframe src="${frame}"></iframe></body></html>`
        : "ok",
      { "accept-ch": "Sec-CH-UA-Full-Version-List" },
    );
  }
  else if (path === "/who.js")
  {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end("fetch('/who-in-a-worker')");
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
  else if (path === "/redirect" || path === "/redirect-twice" || path === "/redirect-localhost")
  {
    const host = path === "/redirect-localhost" ? "localhost" : "127.0.0.1";
    const location = path === "/redirect-twice" ? "/redirect" : `http://${host}:${String(insidePort)}/`;
    response.writeHead(302, { location, "access-control-allow-origin": "*" });
    response.end();
  }
  else if (path === "/redirected-parts")
  {
    // The frame comes from another site, so another process of the browser draws it.
    const other = `http://localhost:${String(request.socket.localPort)}/redirected-frame`;
    page(
      response,
      `<html><body><p id="r">waiting</p><iframe src="/redirect"></iframe><iframe src="${other}"></iframe><script>
new Worker("/worker.js");fetch("/redirect").then(function(r){return r.text()},function(){return "blocked"}).then(function(t){document.getElementById("r").textContent=t})
</script></body></html>`,
    );
  }
  else if (path === "/redirected-frame")
  {
    page(
      response,
      "<html><body><script>fetch('/redirect',{mode:'no-cors'}).catch(function(){})</script></body></html>",
    );
  }
  else if (path === "/worker.js")
  {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end("fetch('/redirect',{mode:'no-cors'}).catch(function(){})");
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
  // An address of the inside that answers, so that one that is reached is never taken for one that is refused.
  inside = createServer((_request, response) =>
  {
    insideHits += 1;
    page(response, "<html><body>internal answer</body></html>", { "access-control-allow-origin": "*" });
  });
  await new Promise<void>((resolve) => inside.listen(0, "0.0.0.0", resolve));
  const insideAddress = inside.address();
  if (insideAddress === null || typeof insideAddress === "string") throw new Error("The inside has no port");
  insidePort = insideAddress.port;
  site = createServer(route);
  site.on("upgrade", (_request, socket) =>
  {
    upgrades += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => site.listen(0, "0.0.0.0", resolve));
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
        if (url.origin === origin || url.host === `localhost:${new URL(origin).port}`) return true;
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
    inside.close(() => resolve());
    inside.closeAllConnections();
  });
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

  it("says which Chrome is running and that it is the agent of Jarvix, also in a worker and in a frame, and never that it has no window", async () =>
  {
    await renderer.render(`${origin}/who`, limits, never);
    // Opened again, now that the site asked for the whole versions too.
    await renderer.render(`${origin}/who`, limits, never);
    expect(told.length).toBeGreaterThanOrEqual(6);
    for (const headers of told)
    {
      expect(headers["user-agent"]).toMatch(
        /^Mozilla\/5\.0 \(X11; Linux [^)]+\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\S+ Safari\/537\.36 \(compatible; JarvixAgent\/1\.0; \+https:\/\/agentjarvix\.com\/agent\)$/u,
      );
      expect(JSON.stringify(headers)).not.toMatch(/headless/iu);
    }
    const version = /Chrome\/(\d+)/u.exec(told[0]?.["user-agent"] ?? "")?.[1];
    expect(told[0]?.["sec-ch-ua"]).toContain(`"Chromium";v="${version ?? "none"}"`);
    expect(told[0]?.["sec-ch-ua-platform"]).toBe("\"Linux\"");
    expect(told[0]?.["accept-language"]).toMatch(/^pt-BR/u);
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

  it("does not let the page reach an internal address by script", async () =>
  {
    const result = await renderer.render(`${origin}/internal`, limits, never);
    expect(result.html).toContain("blocked,blocked,blocked,blocked");
    expect(result.html).not.toContain("reached");
  });

  it("refuses a redirect to an internal address that answers, at any hop, and never reaches it", async () =>
  {
    for (const path of ["/redirect", "/redirect-twice", "/redirect-localhost"])
    {
      await expect(renderer.render(`${origin}${path}`, limits, never)).rejects.toMatchObject({
        code: "NOT_PUBLIC",
      });
    }
    expect(insideHits).toBe(0);
  });

  it("reaches no internal address when a script, a worker or a frame of the page is redirected", async () =>
  {
    hits.length = 0;
    const result = await renderer.render(`${origin}/redirected-parts`, limits, never);
    expect(result.html).toContain("blocked");
    // The script, the frame, the worker and the frame of another site were each redirected.
    expect(hits.filter((path) => path === "/redirect")).toHaveLength(4);
    expect(insideHits).toBe(0);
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
