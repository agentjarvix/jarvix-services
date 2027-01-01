import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
  type Request,
  type Response,
  type Route,
} from "playwright-core";
import {
  type ActionResult,
  type FormAction,
  type IBrowserSession,
  type ISessionEngine,
  MayHaveBeenSentError,
  NotSentError,
  type SessionAction,
  SessionFailure,
  type SignInCredentials,
  type SiteStart,
  type SubmitAction,
  type SubmitField,
} from "../../domain/browser-session.ts";
import { isSameForm } from "../../domain/services/form-descriptor.ts";
import { isAllowedRequest, isOpenableAddress } from "../../domain/services/request-address.ts";
import { siteOf } from "../../domain/services/site-domain.ts";
import { installedBrowserName } from "./browser-name.ts";
import { readForm } from "./form-reader.ts";
import { pageMarkup } from "./page-markup.ts";
import { type PageSnapshot, snapshotPage } from "./page-snapshot.ts";
import { guardRequests } from "./request-guard.ts";

/** What the engine is told when it starts. */
export interface ChromiumSessionOptions
{
  /** Chromium's own sandbox, as for the public pages. */
  readonly sandbox: boolean;
  /** The most characters a page may come as; a page past it is refused, never cut, so that a form is never half read. */
  readonly maxPageChars: number;
  /** The most bytes the HTML of a page to keep may have, as JSON; a page past it is refused, never cut. */
  readonly maxMarkupBytes: number;
  /** The longest a page may take to load. */
  readonly navigationMs: number;
  /** Where the profile folders go; the pod's temporary folder. */
  readonly folder?: string;
  /** What a request of a page may reach; the rule of public addresses unless a test serves its own site. */
  readonly allowRequest?: (address: string) => boolean;
}

/** Resources a page of text never needs. */
const unneededResources: ReadonlySet<string> = new Set(["image", "font", "media"]);

/** Fields that ask for the code of an authenticator, or one sent by the site. */
const codeFieldSelector = [
  "input[autocomplete=\"one-time-code\"]",
  "input[name*=\"otp\" i]",
  "input[id*=\"otp\" i]",
  "input[name*=\"code\" i]",
  "input[id*=\"code\" i]",
  "input[name*=\"token\" i]",
  "input[id*=\"token\" i]",
  "input[name*=\"2fa\" i]",
].join(", ");

/** Boxes where a person's name or e-mail goes, before the password. */
const userFieldSelector = [
  "input:not([type])",
  "input[type=\"text\"]",
  "input[type=\"email\"]",
  "input[type=\"tel\"]",
].join(", ");

/** With no traffic for this long, a page has loaded. */
const quietMs = 500;
/** The longest a page counts as loading, when its traffic never stops. */
const longestLoadMs = 10_000;
/** After a form is sent the page may think before it sends, so the quiet is waited for longer. */
const quietAfterSendMs = 1500;
/** The longest that is waited after something that loads no page. */
const longestActionMs = 3000;

/** A box of a form and what it must hold before the click. */
interface SubmitBox
{
  readonly box: Locator;
  readonly value: string;
}

/** Where a page is: which load it is of, and its address. */
interface PageMoment
{
  readonly loads: number;
  readonly address: string;
}

/** How a box is filled and read back. */
type BoxKind = "select" | "check" | "text";

function hostOf(address: string): string
{
  return new URL(address).hostname.toLowerCase();
}

/** The address of a document: what comes after `#` is a place in it. */
function documentOf(address: string): string
{
  const url = new URL(address);
  url.hash = "";
  return url.href;
}

/** What the site answered for the address that was asked, while the page is still of that address; otherwise null. */
function statusOf(answer: Response | null, page: Page): number | null
{
  if (answer === null || answer.request().redirectedFrom() !== null) return null;
  return documentOf(answer.url()) === documentOf(page.url()) ? answer.status() : null;
}

/**
 * One person's Chromium: a process and a profile folder of its own, launched for the session and gone when it ends. It
 * signs in with the program's own code, when the site has a sign-in, and then lets the agent read, go to an address,
 * follow, search, type, choose and send a form of one page.
 *
 * Once a page has loaded, nothing in it can send: a request that is not a GET or a HEAD is cut until the next page or an
 * approved `submit`. The page itself stays in the site, which is the domain of its address and of where that led, and
 * goes to a host of the sign-in only when the site sends it there. This is the only file that names the engine for
 * sessions.
 */
class ChromiumBrowserSession implements IBrowserSession
{
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private folder: string | null = null;
  private closed = false;
  /** The domains of the site: that of its address and that of the page where the start ended. */
  private readonly site = new Set<string>();
  /** The hosts that the sign-in passed through. */
  private readonly signInHosts = new Set<string>();
  private hasSignIn = false;
  /** The start: the site is still being reached and signed in to. */
  private starting = true;
  private leftTheSite = false;
  /** The page itself tried to go to an address that is not public, by redirect or by script. */
  private wentInside = false;
  /** A page is loading, or an approved form is being sent: only then may the page send. */
  private maySend = false;
  /** Something of the site tried to send after the page had loaded, during the action in progress. */
  private blockedSend = false;
  /** What was cut was the page itself being sent, as a form is, and not something in it. */
  private cutPage = false;
  /** Which load is the last one, and its end. */
  private loads = 0;
  private loaded: Promise<void> = Promise.resolve();
  private readonly traffic = new Set<Request>();
  private lastTraffic = 0;
  private lastRef = 0;

  public constructor(private readonly options: ChromiumSessionOptions)
  {}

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

  private async launch(): Promise<Page>
  {
    const userAgent = await installedBrowserName(this.options.sandbox);
    const folder = await mkdtemp(join(this.options.folder ?? tmpdir(), "wb-session-"));
    this.folder = folder;
    const context = await chromium.launchPersistentContext(folder, {
      userAgent,
      chromiumSandbox: this.options.sandbox,
      acceptDownloads: false,
      serviceWorkers: "block",
      permissions: [],
      javaScriptEnabled: true,
      locale: "pt-BR",
      args: [
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-component-update",
        "--disk-cache-size=1",
        "--media-cache-size=1",
        "--force-webrtc-ip-handling-policy",
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      ],
    });
    // A session ended while Chromium was starting leaves nothing behind.
    if (this.closed)
    {
      await context.close().catch(() => undefined);
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
      throw new SessionFailure("SITE_ERROR", "The session is closed");
    }
    this.context = context;
    const browser = context.browser();
    if (browser === null) throw new SessionFailure("SITE_ERROR", "The browser could not be guarded");
    await guardRequests(browser, (address) => this.allowRequest(address));
    // The service starts through tsx, which wraps every named function in a helper of its own. The functions that read a
    // page run inside the page, where that helper does not exist.
    await context.addInitScript({ content: "globalThis.__name = (value) => value;" });
    await context.routeWebSocket(/.*/u, (socket) => void socket.close());
    await context.route("**/*", (route: Route) => this.route(route));
    const page = await context.newPage();
    page.on("popup", (popup) => void popup.close().catch(() => undefined));
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
    page.on("download", (download) => void download.cancel().catch(() => undefined));
    page.on("request", (request) =>
    {
      this.traffic.add(request);
      this.lastTraffic = Date.now();
    });
    const ended = (request: Request): void =>
    {
      this.traffic.delete(request);
      this.lastTraffic = Date.now();
    };
    page.on("requestfinished", ended);
    page.on("requestfailed", (request) =>
    {
      if (this.isOfPage(request) && !this.allowRequest(request.url())) this.wentInside = true;
      ended(request);
    });
    // What the page before was still asking for does not hold the new one.
    page.on("framenavigated", (frame) =>
    {
      if (frame === page.mainFrame()) this.traffic.clear();
    });
    this.page = page;
    return page;
  }

  private isOfSite(address: string): boolean
  {
    return this.allowRequest(address) && this.site.has(siteOf(address));
  }

  /** Whether a request is for the page itself, and not for something in it or for a window it opened. */
  private isOfPage(request: Request): boolean
  {
    if (!request.isNavigationRequest()) return false;
    try
    {
      return request.frame() === this.page?.mainFrame();
    }
    catch
    {
      // A window that is only opening has no frame yet, and it is closed.
      return false;
    }
  }

  /** Every request of the page: public addresses only, no sending once it loaded, and the page itself only in the site. */
  private route(route: Route): Promise<void>
  {
    const request: Request = route.request();
    const address = request.url();
    if (!this.allowRequest(address)) return route.abort();
    const isPage = this.isOfPage(request);
    const reads = ["GET", "HEAD", "OPTIONS"].includes(request.method());
    if (!reads && !this.starting && !this.maySend)
    {
      // The counters that sites keep of their visitors are cut too, and say nothing about the page.
      if (this.isOfSite(address) && request.resourceType() !== "ping") this.blockedSend = true;
      if (isPage) this.cutPage = true;
      return route.abort();
    }
    if (isPage)
    {
      if (this.starting) this.signInHosts.add(hostOf(address));
      else if (!this.isOfSite(address) && !this.signInHosts.has(hostOf(address)))
      {
        this.leftTheSite = true;
        return route.abort();
      }
      if (!this.maySend) this.beginLoad();
    }
    return unneededResources.has(request.resourceType()) ? route.abort() : route.continue();
  }

  /** What the page tried until now, to leave the site or to send, does not count for what comes next. */
  private forgetTries(): void
  {
    this.leftTheSite = false;
    this.wentInside = false;
    this.blockedSend = false;
    this.cutPage = false;
  }

  /** From now the page may send, until it has loaded. */
  private beginLoad(quiet = quietMs, longest = longestLoadMs): void
  {
    this.maySend = true;
    this.loads += 1;
    const load = this.loads;
    this.loaded = this.quiet(quiet, longest).then(() =>
    {
      if (load === this.loads) this.maySend = false;
    });
  }

  /** Waits until the page asks for nothing for a while, or the longest time passes. */
  private async quiet(quiet: number, longest: number): Promise<void>
  {
    const until = Date.now() + longest;
    this.lastTraffic = Date.now();
    while (!this.closed && Date.now() < until)
    {
      if (this.traffic.size === 0 && Date.now() - this.lastTraffic >= quiet) return;
      await delay(50);
    }
  }

  /** Goes to an address, as whoever clicks a link of the page `from`. Gives null when no document was loaded. */
  private async goTo(page: Page, address: string, from?: string): Promise<Response | null>
  {
    this.beginLoad();
    let answer: Response | null;
    try
    {
      answer = await page.goto(address, {
        waitUntil: "load",
        timeout: this.options.navigationMs,
        ...(from === undefined ? {} : { referer: from }),
      });
    }
    catch (error)
    {
      if (!this.wentInside) throw error;
      throw new SessionFailure("OFF_SITE", "The site leads to an address that is not public", {
        cause: error,
      });
    }
    if (answer !== null && !this.allowRequest(answer.url()))
    {
      throw new SessionFailure("OFF_SITE", "The site leads to an address that is not public");
    }
    return answer;
  }

  private current(): Page
  {
    if (this.page === null || this.closed) throw new SessionFailure("SITE_ERROR", "The session is closed");
    return this.page;
  }

  /** Waits for the page to draw itself, and for a load that began meanwhile. */
  private async settle(page: Page): Promise<void>
  {
    await page.waitForLoadState("load", { timeout: this.options.navigationMs }).catch(() => undefined);
    await this.quiet(quietMs, longestActionMs);
    await this.loaded;
  }

  private async snapshot(page: Page): Promise<PageSnapshot>
  {
    this.lastRef = 0;
    const drawn = await snapshotPage(page, this.options.maxPageChars);
    if (drawn === null) throw new SessionFailure("TOO_LARGE", "The page is too large to be read");
    this.lastRef = drawn.refs;
    return drawn;
  }

  private async pressSubmit(field: Locator): Promise<void>
  {
    const button = field.locator("xpath=ancestor::form[1]")
      .locator("button[type=\"submit\"], input[type=\"submit\"], button:not([type])")
      .first();
    if (await button.count() > 0) await button.click({ timeout: this.options.navigationMs });
    else await field.press("Enter");
  }

  public async start(site: SiteStart, signal: AbortSignal): Promise<string>
  {
    signal.addEventListener("abort", () => void this.close(), { once: true });
    if (!this.allowStart(site.siteUrl))
    {
      throw new SessionFailure("OFF_SITE", "The address is not public");
    }
    try
    {
      this.hasSignIn = site.signIn !== null;
      const page = await this.launch();
      await this.goTo(page, site.siteUrl);
      await this.settle(page);
      if (site.signIn !== null) await this.fillSignIn(page, site.signIn);
      if (!this.allowRequest(page.url()))
      {
        throw new SessionFailure("OFF_SITE", "The site leads to an address that is not public");
      }
      // A registered address may lead to another domain, such as an old name of the site.
      this.site.add(siteOf(site.siteUrl)).add(siteOf(page.url()));
      if (site.signIn === null) this.signInHosts.clear();
      this.starting = false;
      return (await this.snapshot(page)).text;
    }
    catch (error)
    {
      if (error instanceof SessionFailure) throw error;
      throw new SessionFailure("SITE_ERROR", "The site could not be reached", { cause: error });
    }
  }

  private async sendSignIn(field: Locator): Promise<void>
  {
    this.beginLoad(quietAfterSendMs, this.options.navigationMs);
    await this.pressSubmit(field);
  }

  private async fillSignIn(page: Page, credentials: SignInCredentials): Promise<void>
  {
    const passwordBox = (): Locator => page.locator("input[type=\"password\"]:visible").first();
    const userBox = (): Locator => page.locator(userFieldSelector).locator("visible=true").first();
    if (await passwordBox().count() === 0)
    {
      // A sign-in in two steps: the name first, and the password on the next page.
      if (await userBox().count() === 0) throw new SessionFailure("NO_SIGN_IN_FORM", "No sign-in form");
      await userBox().fill(credentials.username);
      await this.sendSignIn(userBox());
      await this.settle(page);
      if (await passwordBox().count() === 0) throw new SessionFailure("NO_SIGN_IN_FORM", "No sign-in form");
    }
    else if (await userBox().count() > 0)
    {
      await userBox().fill(credentials.username);
    }
    await passwordBox().fill(credentials.password);
    await this.sendSignIn(passwordBox());
    await this.settle(page);
    const codeBox = page.locator(codeFieldSelector).locator("visible=true").first();
    if (await codeBox.count() > 0)
    {
      if (credentials.code === undefined) throw new SessionFailure("CODE_NEEDED", "The site asks for a code");
      await codeBox.fill(credentials.code);
      await this.sendSignIn(codeBox);
      await this.settle(page);
      if (await page.locator(codeFieldSelector).locator("visible=true").count() > 0)
      {
        throw new SessionFailure("WRONG_CREDENTIALS", "The site did not take the code");
      }
    }
    if (await passwordBox().count() > 0)
    {
      throw new SessionFailure("WRONG_CREDENTIALS", "The site did not sign in");
    }
  }

  private locate(page: Page, ref: number): Locator
  {
    return page.locator(`[data-jx-ref="${String(ref)}"]`);
  }

  /** A place of the last page the agent was given; a ref past the last one was never given. */
  private element(page: Page, ref: number): Locator
  {
    if (ref > this.lastRef) throw new SessionFailure("UNKNOWN_REF", "No such place on the page");
    return this.locate(page, ref);
  }

  private async existing(page: Page, ref: number): Promise<Locator>
  {
    const found = this.element(page, ref);
    if (await found.count() === 0) throw new SessionFailure("UNKNOWN_REF", "No such place on the page");
    return found.first();
  }

  /**
   * The page after an action: signed out when a site with a sign-in shows its password box again, off the site when it was
   * sent away, and blocked when something in it tried to send. A `read` gives the page also after a blocked send.
   */
  private async after(page: Page, isRead = false): Promise<PageSnapshot>
  {
    // The places of the page before are not places of this one, also when this one is refused.
    this.lastRef = 0;
    await this.settle(page);
    if (this.leftTheSite) throw new SessionFailure("OFF_SITE", "The page leads away from the site");
    const isInSite = this.isOfSite(page.url());
    const asksToSignIn = await page.locator("input[type=\"password\"]:visible").count() > 0;
    if (this.hasSignIn && (asksToSignIn || (!isInSite && this.signInHosts.has(hostOf(page.url())))))
    {
      throw new SessionFailure("SIGNED_OUT", "The site asks to sign in again");
    }
    if (!isInSite) throw new SessionFailure("OFF_SITE", "The page leads away from the site");
    if (this.blockedSend && !isRead) throw new SessionFailure("BLOCKED_SEND", "The page tried to send");
    return this.snapshot(page);
  }

  public async act(action: SessionAction, signal: AbortSignal): Promise<ActionResult>
  {
    signal.addEventListener("abort", () => void this.close(), { once: true });
    const page = this.current();
    this.forgetTries();
    try
    {
      if (action.action === "submit") return await this.submit(page, action);
      if (action.action === "read")
      {
        const { text, plain } = await this.after(page, true);
        const html = await pageMarkup(page, this.options.maxMarkupBytes);
        if (html === null) throw new SessionFailure("TOO_LARGE", "The page is too large to be read");
        return { page: text, sent: false, content: { address: page.url(), html, text: plain } };
      }
      if (action.action === "form")
      {
        return await this.describe(page, action);
      }
      let answer: Response | null = null;
      if (action.action === "open") answer = await this.openAddress(page, action.url);
      else if (action.action === "back")
      {
        this.beginLoad();
        await page.goBack({ waitUntil: "load", timeout: this.options.navigationMs });
      }
      else if (action.action === "search") await this.search(page, action.fields);
      else
      {
        const target = await this.existing(page, action.ref);
        if (action.action === "follow") answer = await this.follow(page, target);
        else if (action.action === "type")
        {
          await target.fill(action.text, { timeout: this.options.navigationMs });
        }
        else await this.choose(target, action.option);
      }
      const { text } = await this.after(page);
      const httpStatus = statusOf(answer, page);
      return { page: text, sent: false, ...(httpStatus === null ? {} : { httpStatus }) };
    }
    catch (error)
    {
      if (
        error instanceof SessionFailure || error instanceof NotSentError
        || error instanceof MayHaveBeenSentError
      ) throw error;
      throw new SessionFailure("SITE_ERROR", "The page did not answer", { cause: error });
    }
  }

  private openAddress(page: Page, address: string): Promise<Response | null>
  {
    if (!URL.canParse(address) || !this.allowStart(address) || !this.isOfSite(address))
    {
      throw new SessionFailure("OFF_SITE", "The address is not of the site");
    }
    return this.goTo(page, address);
  }

  /** Goes where a link leads, without a click: a script on the link never runs. */
  private async follow(page: Page, link: Locator): Promise<Response | null>
  {
    const address = await link.evaluate((element: Element): string | null =>
      element instanceof HTMLAnchorElement ? element.href : null
    );
    if (address === null) throw new SessionFailure("UNKNOWN_REF", "That place is not a link");
    if (!this.isOfSite(address)) throw new SessionFailure("OFF_SITE", "The link leads away from the site");
    return await this.goTo(page, address, page.url());
  }

  /**
   * Fills the boxes of a search and asks. A form that sends by POST is refused before anything is written, and what a
   * script would send instead is cut as at any other time.
   */
  private async search(page: Page, fields: readonly SubmitField[]): Promise<void>
  {
    const boxes: SubmitBox[] = [];
    for (const field of fields)
    {
      const box = await this.existing(page, field.ref);
      const reads = await box.evaluate((element: Element): boolean =>
        (element instanceof HTMLInputElement || element instanceof HTMLSelectElement
          || element instanceof HTMLTextAreaElement)
        && element.form?.getAttribute("method")?.toLowerCase() !== "post"
      );
      if (!reads) throw new SessionFailure("NOT_A_SEARCH", "The form is not a search");
      boxes.push({ box, value: field.value });
    }
    for (const box of boxes)
    {
      await this.write(box);
      await this.check(box);
    }
    const last = boxes.at(-1);
    if (last !== undefined) await this.pressSubmit(last.box);
  }

  private async choose(target: Locator, option: string): Promise<void>
  {
    const chosen = await target.selectOption({ label: option }, { timeout: 3000 }).catch(() => []);
    if (chosen.length > 0) return;
    const byValue = await target.selectOption({ value: option }, { timeout: 3000 }).catch(() => []);
    if (byValue.length === 0) throw new SessionFailure("UNKNOWN_REF", "No such choice");
  }

  private boxesOf(page: Page, fields: readonly SubmitField[]): Promise<readonly SubmitBox[]>
  {
    return Promise.all(fields.map(async (field) =>
    {
      const box = this.locate(page, field.ref);
      if (field.ref > this.lastRef || await box.count() === 0) throw new NotSentError("MISSING_FIELD");
      return { box: box.first(), value: field.value };
    }));
  }

  private momentOf(page: Page): PageMoment
  {
    return { loads: this.loads, address: page.url() };
  }

  /** Whether the page has changed its address or its document since then. */
  private hasMoved(page: Page, before: PageMoment): boolean
  {
    return this.loads !== before.loads || page.url() !== before.address;
  }

  /**
   * Writes the boxes, lets the page answer, and refuses when one does not hold what was written. A page that sends itself
   * when a box changes is refused too: by POST it was cut and nothing went out, and otherwise something may have gone.
   */
  private async fill(page: Page, boxes: readonly SubmitBox[]): Promise<void>
  {
    const before = this.momentOf(page);
    let failure: unknown = null;
    try
    {
      for (const box of boxes) await this.write(box);
      // Many pages answer a box only when it is left. It is left now, and not by the click, so that what the page does
      // then is seen before anything is sent.
      await page.evaluate(() =>
      {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      await this.quiet(quietMs, longestActionMs);
      for (const box of boxes) await this.check(box);
    }
    catch (error)
    {
      failure = error;
      await this.quiet(quietMs, longestActionMs);
    }
    // Chromium leaves the page when its own sending is cut, and shows an error in its place: that is not a page it went to.
    if (this.cutPage && this.loads === before.loads)
    {
      throw new SessionFailure("BLOCKED_SEND", "Filling the form made the page send itself");
    }
    if (this.hasMoved(page, before))
    {
      throw new SessionFailure("NAVIGATED", "Filling the form made the page move on");
    }
    if (failure !== null) throw failure instanceof NotSentError ? failure : new NotSentError("MISMATCH");
  }

  /** The form of a button once its boxes are filled, read after the page got its new numbers, so that all of it is of one page. */
  private async describe(page: Page, action: FormAction): Promise<ActionResult>
  {
    const place = await this.existing(page, action.button.ref);
    const button = await place.elementHandle({ timeout: 3000 });
    const boxes = await this.boxesOf(page, action.fields ?? []);
    const before = this.momentOf(page);
    if (boxes.length > 0) await this.fill(page, boxes);
    const { text, labels } = await this.after(page, true);
    if (boxes.length > 0 && this.hasMoved(page, before))
    {
      throw new SessionFailure("NAVIGATED", "Filling the form made the page move on");
    }
    const { form, details } = await readForm(button, labels);
    if (details === null)
    {
      throw new SessionFailure("UNKNOWN_REF", "A part of the form has no number in the page");
    }
    return { page: text, sent: false, form, details };
  }

  /**
   * Fills the boxes, reads them back, compares the form with the approved one, and clicks once. Everything that can refuse
   * happens before the click, while the page still cannot send, and nothing after the click is told as not sent.
   */
  private async submit(page: Page, action: SubmitAction): Promise<ActionResult>
  {
    const place = action.button.ref;
    const button = this.locate(page, place).first();
    if (place > this.lastRef || await button.count() === 0) throw new NotSentError("MISSING_BUTTON");
    const boxes = await this.boxesOf(page, action.fields);
    let form;
    try
    {
      await this.fill(page, boxes);
      // A page may take the button away while its boxes are filled.
      if (await button.count() === 0) throw new NotSentError("MISSING_BUTTON");
      form = (await readForm(await button.elementHandle({ timeout: 3000 }), [])).form;
    }
    catch (error)
    {
      // The page went on by itself with what was written in it.
      if (error instanceof SessionFailure && error.code === "NAVIGATED")
      {
        throw new MayHaveBeenSentError({ cause: error });
      }
      if (error instanceof NotSentError || error instanceof SessionFailure) throw error;
      throw new NotSentError("MISMATCH");
    }
    if (!isSameForm(form, action.form)) throw new NotSentError("MISMATCH");
    if (!this.isOfSite(form.target))
    {
      throw new SessionFailure("OFF_SITE", "The form is sent away from the site");
    }
    // From here the form may be taken by the site whatever happens next.
    this.forgetTries();
    this.beginLoad(quietAfterSendMs, this.options.navigationMs);
    try
    {
      await button.click({ timeout: this.options.navigationMs });
      await this.settle(page);
      if (this.leftTheSite || this.blockedSend || !this.isOfSite(page.url()))
      {
        throw new MayHaveBeenSentError();
      }
      return { page: (await this.snapshot(page)).text, sent: true, form };
    }
    catch (error)
    {
      if (error instanceof MayHaveBeenSentError) throw error;
      throw new MayHaveBeenSentError({ cause: error });
    }
  }

  private kindOf(box: Locator): Promise<BoxKind>
  {
    return box.evaluate((element: Element): BoxKind =>
    {
      if (element instanceof HTMLSelectElement) return "select";
      const isCheck = element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type);
      return isCheck ? "check" : "text";
    });
  }

  private async write({ box, value }: SubmitBox): Promise<void>
  {
    const kind = await this.kindOf(box);
    if (kind === "select") await this.choose(box, value);
    else if (kind === "check") await box.setChecked(value === "true", { timeout: 3000 });
    else await box.fill(value, { timeout: 3000 });
  }

  /** Refuses when a box does not hold what was written in it. */
  private async check({ box, value }: SubmitBox): Promise<void>
  {
    const kind = await this.kindOf(box);
    let isHeld: boolean;
    if (kind === "select")
    {
      const selected = await box.evaluate((element: Element): string[] =>
        element instanceof HTMLSelectElement
          ? [...element.selectedOptions].flatMap((option) => [option.label, option.value])
          : []
      );
      isHeld = selected.includes(value);
    }
    else if (kind === "check") isHeld = await box.isChecked() === (value === "true");
    else isHeld = await box.inputValue() === value;
    if (!isHeld) throw new NotSentError("MISMATCH");
  }

  public async close(): Promise<void>
  {
    if (this.closed) return;
    this.closed = true;
    const context = this.context;
    const folder = this.folder;
    this.context = null;
    this.page = null;
    if (context !== null) await context.close().catch(() => undefined);
    if (folder !== null) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Starts a Chromium for each session, each with a profile of its own that is deleted with it. */
export class ChromiumSessionEngine implements ISessionEngine
{
  public constructor(private readonly options: ChromiumSessionOptions)
  {}

  public start(): Promise<IBrowserSession>
  {
    return Promise.resolve(new ChromiumBrowserSession(this.options));
  }
}
