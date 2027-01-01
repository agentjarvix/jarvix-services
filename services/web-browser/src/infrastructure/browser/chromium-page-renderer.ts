import { type Browser, chromium, errors, type Route } from "playwright-core";
import {
  type IPageRenderer,
  type PageLimits,
  PageRefusedError,
  type RenderedPage,
} from "../../domain/page-renderer.ts";
import { isAllowedRequest, isOpenableAddress } from "../../domain/services/request-address.ts";
import { browserName } from "./browser-name.ts";
import { guardRequests } from "./request-guard.ts";

/** What the text of a page does not need, and so is never loaded: it saves time, memory and the site's traffic. */
const unneededResources: ReadonlySet<string> = new Set(["image", "font", "media"]);

/** The most the page may wait for the network to go quiet after it loaded, so a page that never stops still ends. */
const quietWaitMs = 5000;

/** A pause for scripts that draw after the network went quiet. */
const settleMs = 300;

/** What a page gives back from inside the browser: its HTML without the code that only runs the page, or null when it is far too big. */
interface DrawnPage
{
  readonly html: string | null;
  readonly contentType: string;
}

/** What the engine is told when it starts. */
export interface ChromiumOptions
{
  /** Chromium's own sandbox; off only where the pod and the network rule are the boundary and the pod cannot give it user namespaces. */
  readonly sandbox: boolean;
  /** What a request of a page may reach; the rule of public addresses unless a test serves its own site. */
  readonly allowRequest?: (address: string) => boolean;
}

/** Whether the main document answered something a browser can draw as a page. */
function isHtml(contentType: string): boolean
{
  return /^(text\/html|application\/xhtml\+xml)\b/iu.test(contentType);
}

/**
 * Draws a page in Chromium through Playwright, each page in a context of its own: no cookie, no sign-in and nothing of
 * the page before. Downloads are refused, dialogs dismissed, popups closed, and images, fonts and media never load.
 * This is the only file that names the engine.
 */
export class ChromiumPageRenderer implements IPageRenderer
{
  private browser: Promise<Browser> | null = null;

  public constructor(private readonly options: ChromiumOptions)
  {}

  private launched(): Promise<Browser>
  {
    this.browser ??= chromium
      .launch({
        chromiumSandbox: this.options.sandbox,
        args: [
          "--disable-extensions",
          "--disable-background-networking",
          "--disable-component-update",
          // A page may not send UDP (STUN) to an address of its choice.
          "--force-webrtc-ip-handling-policy",
          "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      })
      .then(async (browser) =>
      {
        try
        {
          await guardRequests(browser, (address) => this.allowRequest(address));
        }
        catch (error)
        {
          await browser.close().catch(() => undefined);
          throw error;
        }
        // A browser that died is launched again by the next page.
        browser.on("disconnected", () =>
        {
          this.browser = null;
        });
        return browser;
      })
      .catch((error: unknown) =>
      {
        this.browser = null;
        throw error;
      });
    return this.browser;
  }

  private allowRequest(address: string): boolean
  {
    return (this.options.allowRequest ?? isAllowedRequest)(address);
  }

  private allowStart(address: string): boolean
  {
    return this.options.allowRequest === undefined
      ? isOpenableAddress(address)
      : this.options.allowRequest(address);
  }

  public async render(address: string, limits: PageLimits, signal: AbortSignal): Promise<RenderedPage>
  {
    // One deadline for the whole page: the lane's time is the longest a place is held, launching Chromium included.
    const deadline = Date.now() + limits.timeoutMs;
    if (!this.allowStart(address))
    {
      throw new PageRefusedError("NOT_PUBLIC", "The address is not a public web address");
    }
    const browser = await this.launched();
    const userAgent = await browserName(browser);
    const context = await browser.newContext({
      userAgent,
      acceptDownloads: false,
      serviceWorkers: "block",
      permissions: [],
      javaScriptEnabled: true,
      locale: "pt-BR",
    });
    const abort = (): void => void context.close().catch(() => undefined);
    signal.addEventListener("abort", abort, { once: true });
    const navigation = { blocked: false };
    try
    {
      // A page is only read, so it opens no WebSocket: the route below does not see them, and one is closed at once.
      await context.routeWebSocket(/.*/u, (socket) => void socket.close());
      await context.route("**/*", (route: Route) =>
      {
        const request = route.request();
        const isNeeded = this.allowRequest(request.url()) && !unneededResources.has(request.resourceType());
        return isNeeded ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.on("popup", (popup) => void popup.close().catch(() => undefined));
      page.on("requestfailed", (failed) =>
      {
        // A page of the site that goes to an internal address, by redirect or by script, is told apart from a failure.
        if (failed.isNavigationRequest() && !this.allowRequest(failed.url())) navigation.blocked = true;
      });
      page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
      page.on("download", (download) => void download.cancel().catch(() => undefined));
      const response = await page.goto(address, {
        waitUntil: "load",
        timeout: Math.max(1, deadline - Date.now()),
      });
      if (response === null) throw new PageRefusedError("CANNOT_OPEN", "The site gave no page");
      if (!this.allowRequest(response.url()))
      {
        throw new PageRefusedError("NOT_PUBLIC", "The page leads to an address that is not public");
      }
      const contentType = response.headers()["content-type"] ?? "";
      if (!isHtml(contentType))
      {
        throw new PageRefusedError("NOT_A_PAGE", "The address does not give a web page");
      }
      // What is left of the time goes to the quiet wait and the pause; with none left the page is taken as it is.
      const quietMs = Math.min(quietWaitMs, deadline - Date.now());
      if (quietMs > 0)
      {
        await page.waitForLoadState("networkidle", { timeout: quietMs }).catch(() => undefined);
      }
      const settle = Math.min(settleMs, deadline - Date.now());
      if (settle > 0) await page.waitForTimeout(settle);
      const drawn = await page.evaluate((maxChars: number): DrawnPage =>
      {
        const root = document.documentElement.cloneNode(true);
        if (!(root instanceof Element)) return { html: null, contentType: document.contentType };
        for (const element of root.querySelectorAll("script, style, noscript")) element.remove();
        const html = root.outerHTML;
        return {
          html: html.length > maxChars ? null : `<!DOCTYPE html>${html}`,
          contentType: document.contentType,
        };
      }, limits.maxBytes);
      if (drawn.html === null || Buffer.byteLength(drawn.html) > limits.maxBytes)
      {
        throw new PageRefusedError("TOO_LARGE", "The page is too large to be read");
      }
      return { finalAddress: page.url(), httpStatus: response.status(), contentType, html: drawn.html };
    }
    catch (error)
    {
      if (error instanceof PageRefusedError) throw error;
      if (navigation.blocked)
      {
        throw new PageRefusedError("NOT_PUBLIC", "The page leads to an address that is not public", {
          cause: error,
        });
      }
      if (error instanceof errors.TimeoutError)
      {
        throw new PageRefusedError("TIMEOUT", "The page did not load in time", { cause: error });
      }
      if (error instanceof Error && error.message.includes("Download is starting"))
      {
        throw new PageRefusedError("NOT_A_PAGE", "The address does not give a web page", { cause: error });
      }
      throw new PageRefusedError("CANNOT_OPEN", "The page could not be opened", { cause: error });
    }
    finally
    {
      signal.removeEventListener("abort", abort);
      await context.close().catch(() => undefined);
    }
  }

  public async close(): Promise<void>
  {
    const browser = this.browser;
    this.browser = null;
    if (browser !== null) await (await browser).close().catch(() => undefined);
  }
}
