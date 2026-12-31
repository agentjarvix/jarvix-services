import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
  type Request,
  type Route,
} from "playwright-core";
import {
  type ActionResult,
  type IBrowserSession,
  type ISessionEngine,
  MayHaveBeenSentError,
  NotSentError,
  type SessionAction,
  SessionFailure,
  type SignInCredentials,
  type SubmitField,
} from "../../domain/browser-session.ts";
import { isAllowedRequest, isOpenableAddress } from "../../domain/services/request-address.ts";
import { snapshotPage } from "./page-snapshot.ts";
import { guardRequests } from "./request-guard.ts";

/** What the engine is told when it starts. */
export interface ChromiumSessionOptions
{
  /** Chromium's own sandbox, as for the public pages. */
  readonly sandbox: boolean;
  /** The most characters a page may come as; a page past it is refused, never cut, so that a form is never half read. */
  readonly maxPageChars: number;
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

/** A box of a form and what it must hold before the click. */
interface SubmitBox
{
  readonly box: Locator;
  readonly value: string;
}

function hostOf(address: string): string
{
  return new URL(address).hostname.toLowerCase();
}

/**
 * One person's Chromium: a process and a profile folder of its own, launched for the session and gone when it ends. It
 * signs in with the program's own code, then lets the agent read, follow, type, choose and send a form of one page. A
 * page is only ever followed on the hosts the sign-in passed through. This is the only file that names the engine for
 * sessions.
 */
class ChromiumBrowserSession implements IBrowserSession
{
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private folder: string | null = null;
  private closed = false;
  /** The hosts of the site: filled while the sign-in goes through its redirects, then fixed. */
  private readonly hosts = new Set<string>();
  private collecting = true;
  private leftTheSite = false;
  /** The page itself tried to go to an address that is not public, by redirect or by script. */
  private wentInside = false;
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
    const folder = await mkdtemp(join(this.options.folder ?? tmpdir(), "wb-session-"));
    this.folder = folder;
    const context = await chromium.launchPersistentContext(folder, {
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
    await context.routeWebSocket(/.*/u, (socket) => void socket.close());
    await context.route("**/*", (route: Route) => this.route(route));
    const page = await context.newPage();
    page.on("popup", (popup) => void popup.close().catch(() => undefined));
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
    page.on("download", (download) => void download.cancel().catch(() => undefined));
    page.on("requestfailed", (request) =>
    {
      if (
        request.isNavigationRequest() && !this.allowRequest(request.url())
        && request.frame() === page.mainFrame()
      )
      {
        this.wentInside = true;
      }
    });
    this.page = page;
    return page;
  }

  /** Every request of the page: public addresses only, and for the page itself only the hosts of the site. */
  private route(route: Route): Promise<void>
  {
    const request: Request = route.request();
    const address = request.url();
    if (!this.allowRequest(address)) return route.abort();
    if (request.isNavigationRequest() && request.frame() === this.page?.mainFrame())
    {
      const host = hostOf(address);
      if (this.collecting) this.hosts.add(host);
      else if (!this.hosts.has(host))
      {
        this.leftTheSite = true;
        return route.abort();
      }
    }
    return unneededResources.has(request.resourceType()) ? route.abort() : route.continue();
  }

  private current(): Page
  {
    if (this.page === null || this.closed) throw new SessionFailure("SITE_ERROR", "The session is closed");
    return this.page;
  }

  /** A short wait for the page to draw itself: it loaded, the network went quiet, scripts had a moment. */
  private async settle(page: Page): Promise<void>
  {
    await page.waitForLoadState("load", { timeout: this.options.navigationMs }).catch(() => undefined);
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(300);
  }

  private async snapshot(page: Page): Promise<string>
  {
    this.lastRef = 0;
    const drawn = await snapshotPage(page, this.options.maxPageChars);
    if (drawn === null) throw new SessionFailure("TOO_LARGE", "The page is too large to be read");
    this.lastRef = drawn.refs;
    return drawn.text;
  }

  private async pressSubmit(field: Locator): Promise<void>
  {
    const button = field.locator("xpath=ancestor::form[1]")
      .locator("button[type=\"submit\"], input[type=\"submit\"], button:not([type])")
      .first();
    if (await button.count() > 0) await button.click({ timeout: this.options.navigationMs });
    else await field.press("Enter");
  }

  public async signIn(credentials: SignInCredentials, signal: AbortSignal): Promise<string>
  {
    signal.addEventListener("abort", () => void this.close(), { once: true });
    if (!this.allowStart(credentials.siteUrl))
    {
      throw new SessionFailure("OFF_SITE", "The address is not public");
    }
    try
    {
      this.hosts.add(hostOf(credentials.siteUrl));
      const page = await this.launch();
      await page.goto(credentials.siteUrl, { waitUntil: "load", timeout: this.options.navigationMs });
      await this.settle(page);
      await this.fillSignIn(page, credentials);
      this.collecting = false;
      return await this.snapshot(page);
    }
    catch (error)
    {
      if (error instanceof SessionFailure) throw error;
      if (this.wentInside)
      {
        throw new SessionFailure("OFF_SITE", "The site leads to an address that is not public", {
          cause: error,
        });
      }
      throw new SessionFailure("SITE_ERROR", "The site could not be reached", { cause: error });
    }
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
      await this.pressSubmit(userBox());
      await this.settle(page);
      if (await passwordBox().count() === 0) throw new SessionFailure("NO_SIGN_IN_FORM", "No sign-in form");
    }
    else if (await userBox().count() > 0)
    {
      await userBox().fill(credentials.username);
    }
    await passwordBox().fill(credentials.password);
    await this.pressSubmit(passwordBox());
    await this.settle(page);
    const codeBox = page.locator(codeFieldSelector).locator("visible=true").first();
    if (await codeBox.count() > 0)
    {
      if (credentials.code === undefined) throw new SessionFailure("CODE_NEEDED", "The site asks for a code");
      await codeBox.fill(credentials.code);
      await this.pressSubmit(codeBox);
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

  /** The page after an action: signed out when the site shows its password box again, off the site when it was sent away. */
  private async after(page: Page): Promise<string>
  {
    await this.settle(page);
    if (this.leftTheSite) throw new SessionFailure("OFF_SITE", "The page leads away from the site");
    if (await page.locator("input[type=\"password\"]:visible").count() > 0)
    {
      throw new SessionFailure("SIGNED_OUT", "The site asks to sign in again");
    }
    return this.snapshot(page);
  }

  public async act(action: SessionAction, signal: AbortSignal): Promise<ActionResult>
  {
    signal.addEventListener("abort", () => void this.close(), { once: true });
    const page = this.current();
    this.leftTheSite = false;
    try
    {
      if (action.action === "submit") return await this.submit(page, action.fields, action.button.ref);
      if (action.action === "read") return { page: await this.after(page), sent: false };
      if (action.action === "back")
      {
        await page.goBack({ waitUntil: "load", timeout: this.options.navigationMs });
        return { page: await this.after(page), sent: false };
      }
      const target = await this.existing(page, action.ref);
      if (action.action === "follow")
      {
        const href = await target.getAttribute("href");
        if (href === null) throw new SessionFailure("UNKNOWN_REF", "That place is not a link");
        if (!this.hosts.has(hostOf(new URL(href, page.url()).href)))
        {
          throw new SessionFailure("OFF_SITE", "The link leads away from the site");
        }
        await target.click({ timeout: this.options.navigationMs });
      }
      else if (action.action === "type")
      {
        await target.fill(action.text, { timeout: this.options.navigationMs });
      }
      else
      {
        await this.choose(target, action.option);
      }
      return { page: await this.after(page), sent: false };
    }
    catch (error)
    {
      if (error instanceof SessionFailure || error instanceof NotSentError) throw error;
      throw new SessionFailure("SITE_ERROR", "The page did not answer", { cause: error });
    }
  }

  private async choose(target: Locator, option: string): Promise<void>
  {
    const chosen = await target.selectOption({ label: option }, { timeout: 3000 }).catch(() => []);
    if (chosen.length > 0) return;
    const byValue = await target.selectOption({ value: option }, { timeout: 3000 }).catch(() => []);
    if (byValue.length === 0) throw new SessionFailure("UNKNOWN_REF", "No such choice");
  }

  /**
   * Fills the boxes, reads them back, and clicks once. Everything that can refuse happens before the click, and nothing
   * after the click is told as not sent.
   */
  private async submit(page: Page, fields: readonly SubmitField[], buttonRef: number): Promise<ActionResult>
  {
    const button = this.locate(page, buttonRef);
    if (buttonRef > this.lastRef || await button.count() === 0) throw new NotSentError("MISSING_BUTTON");
    const boxes: SubmitBox[] = [];
    for (const field of fields)
    {
      const box = this.locate(page, field.ref);
      if (field.ref > this.lastRef || await box.count() === 0) throw new NotSentError("MISSING_FIELD");
      boxes.push({ box: box.first(), value: field.value });
    }
    const href = await button.first().getAttribute("href");
    if (href !== null && !this.hosts.has(hostOf(new URL(href, page.url()).href)))
    {
      throw new SessionFailure("OFF_SITE", "The button leads away from the site");
    }
    for (const { box, value } of boxes)
    {
      try
      {
        await this.fillAndCheck(box, value);
      }
      catch (error)
      {
        if (error instanceof NotSentError) throw error;
        throw new NotSentError("MISMATCH");
      }
    }
    // From here the form may be taken by the site whatever happens next.
    try
    {
      await button.first().click({ timeout: this.options.navigationMs });
      await this.settle(page);
      if (this.leftTheSite) throw new MayHaveBeenSentError();
      return { page: await this.snapshot(page), sent: true };
    }
    catch (error)
    {
      if (error instanceof MayHaveBeenSentError) throw error;
      throw new MayHaveBeenSentError({ cause: error });
    }
  }

  private async fillAndCheck(box: Locator, value: string): Promise<void>
  {
    const kind = await box.evaluate((element: Element): string =>
    {
      if (element instanceof HTMLSelectElement) return "select";
      if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio"))
      {
        return "check";
      }
      return "text";
    });
    if (kind === "select")
    {
      await this.choose(box, value);
      const selected = await box.evaluate((element: Element): string[] =>
        element instanceof HTMLSelectElement
          ? [...element.selectedOptions].flatMap((option) => [option.label, option.value])
          : []
      );
      if (!selected.includes(value)) throw new NotSentError("MISMATCH");
    }
    else if (kind === "check")
    {
      await box.setChecked(value === "true", { timeout: 3000 });
      if (await box.isChecked() !== (value === "true")) throw new NotSentError("MISMATCH");
    }
    else
    {
      await box.fill(value, { timeout: 3000 });
      if (await box.inputValue() !== value) throw new NotSentError("MISMATCH");
    }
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
