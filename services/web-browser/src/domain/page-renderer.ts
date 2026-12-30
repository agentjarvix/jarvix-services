/** The two kinds of reading, each with places of its own so that a big site never takes a conversation's place. */
export type LaneName = "CONVERSATION" | "SITE";

/** What a page is bounded by: its time, and its size once the code that only runs the page has been taken out. */
export interface PageLimits
{
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/** A page as the browser drew it. */
export interface RenderedPage
{
  readonly finalAddress: string;
  /** The status the site answered for the page itself; an error status still has a page to read. */
  readonly httpStatus: number;
  readonly contentType: string;
  /** The page's HTML after its scripts ran, without script, style and noscript. */
  readonly html: string;
}

/** Why a page was not given. */
export type RefusalCode =
  | "BUSY"
  | "TOO_LARGE"
  | "NOT_PUBLIC" // blocked: an address that is not public, or a page that tried to reach one
  | "TIMEOUT"
  | "NOT_A_PAGE" // a PDF, a download, anything that is not a web page
  | "CANNOT_OPEN";

/** A page that could not be given, with a reason fit for whoever asked, never the page's own text. */
export class PageRefusedError extends Error
{
  public constructor(public readonly code: RefusalCode, message: string, options?: ErrorOptions)
  {
    super(message, options);
    this.name = "PageRefusedError";
  }
}

/** Opens a page and gives it as it looks after its scripts ran. Nobody outside an implementation knows the engine. */
export interface IPageRenderer
{
  render(address: string, limits: PageLimits, signal: AbortSignal): Promise<RenderedPage>;
  close(): Promise<void>;
}
