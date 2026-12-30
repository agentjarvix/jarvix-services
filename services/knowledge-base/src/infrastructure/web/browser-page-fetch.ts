import { FetchRefusedError, type PublicFetchResult } from "./public-fetcher.ts";
import { type BrowserFailure, BrowserRefusedError, type OpenedPage } from "./web-browser-client.ts";

/** How the reading of a site tells a reason the Web Browser gave for not giving a page. */
interface SaidFailure
{
  readonly failure: FetchRefusedError["failure"];
  readonly text: string;
}

const failureOf: Readonly<Record<BrowserFailure, SaidFailure>> = {
  BUSY: { failure: "NETWORK", text: "The Web Browser had no place for the page now" },
  TOO_LARGE: { failure: "TOO_LARGE", text: "The page is larger than what is read" },
  NOT_PUBLIC: { failure: "ADDRESS", text: "The page leads to an address that is not public" },
  TIMEOUT: { failure: "TIMEOUT", text: "The page took too long to draw" },
  NOT_A_PAGE: { failure: "HTTP_STATUS", text: "The address does not give a web page" },
  CANNOT_OPEN: { failure: "NETWORK", text: "The Web Browser could not open the page" },
  UNAVAILABLE: { failure: "NETWORK", text: "The Web Browser could not be reached" },
};

/** The Web Browser could not take the page now (busy, not reached, could not open): not the page's fault. */
export class BrowserNotAvailableError extends Error
{
  public constructor(message: string)
  {
    super(message);
    this.name = "BrowserNotAvailableError";
  }
}

const notTheirFault: ReadonlySet<BrowserFailure> = new Set(["BUSY", "UNAVAILABLE", "CANNOT_OPEN"]);

/**
 * The page the Web Browser drew, as the reading of a site takes a page it fetched: the same result, and the same
 * refusals, so that a 404 of the site is still a page that is gone. The browser gives text, so it is said to be UTF-8.
 */
export async function pageFromBrowser(
  open: (address: string) => Promise<OpenedPage>,
  address: string,
): Promise<PublicFetchResult>
{
  let page: OpenedPage;
  try
  {
    page = await open(address);
  }
  catch (error)
  {
    if (error instanceof BrowserRefusedError)
    {
      const said = failureOf[error.failure];
      if (notTheirFault.has(error.failure)) throw new BrowserNotAvailableError(said.text);
      throw new FetchRefusedError(said.failure, said.text);
    }
    throw error;
  }
  if (page.httpStatus < 200 || page.httpStatus >= 300)
  {
    throw new FetchRefusedError(
      "HTTP_STATUS",
      `The site answered ${String(page.httpStatus)}`,
      page.httpStatus,
    );
  }
  return {
    status: "OK",
    finalUrl: page.finalAddress,
    contentType: "text/html; charset=utf-8",
    body: Buffer.from(page.html, "utf8"),
    etag: null,
    lastModified: null,
  };
}
