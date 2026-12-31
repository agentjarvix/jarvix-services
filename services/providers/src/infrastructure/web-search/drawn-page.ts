import type { WebPageCaller, WebPageRead } from "../../domain/repositories/provider/i-web-search.ts";

/** A page read well with fewer characters than this came almost empty: its content is drawn by script. */
export const sparsePageCharacters = 200;

/** The most a page of a conversation has in the Web Browser, waiting for a place included. */
export const longestDrawMs = 8000;

/** With less than this a page would hardly be drawn, so it isn't asked for. */
export const shortestDrawMs = 2000;

/** The words of a page as the Web Browser drew it. */
export interface DrawnText
{
  readonly status: "DRAWN";
  readonly text: string;
}

/** No page: no place came free, its time passed, the browser is down, or the browser or the site refused the page. */
export interface NotDrawn
{
  readonly status: "BUSY" | "TIMEOUT" | "DOWN" | "REFUSED";
}

/** Draws a page in a real browser. It never throws: without a page, whoever asks goes on with what it has. */
export interface PageDrawer
{
  draw(address: string, caller: WebPageCaller, timeoutMs: number): Promise<DrawnText | NotDrawn>;
}

/** One use of the browser, to measure whether it is worth it: only the site's domain, never the address or the search. */
export interface DrawnPageLogFields
{
  readonly domain: string;
  readonly result: "USED" | "SHORTER" | NotDrawn["status"];
  readonly charactersBefore: number;
  /** Null when no page was drawn. */
  readonly charactersAfter: number | null;
  readonly milliseconds: number;
}

export interface PageDrawing
{
  readonly drawer: PageDrawer;
  readonly log: (fields: DrawnPageLogFields) => void;
}

/**
 * The page as it was read, or as the browser drew it when it came almost empty and the drawn one says more. A page that
 * could not be read is left as it is: the browser never works around a block. The browser has at most half of what is
 * left, so that what comes after the pages keeps its time.
 */
export async function drawnWhenSparse(
  read: WebPageRead,
  address: string,
  caller: WebPageCaller,
  leftMs: number,
  drawing: PageDrawing,
): Promise<WebPageRead>
{
  if (read.failure !== null || read.text.length >= sparsePageCharacters) return read;
  const timeoutMs = Math.min(longestDrawMs, Math.floor(leftMs / 2));
  if (timeoutMs < shortestDrawMs) return read;
  const started = Date.now();
  const drawn = await drawing.drawer.draw(address, caller, timeoutMs);
  const text = drawn.status === "DRAWN" ? drawn.text : null;
  const isUsed = text !== null && text.length > read.text.length;
  drawing.log({
    domain: new URL(address).hostname,
    result: drawn.status !== "DRAWN" ? drawn.status : isUsed ? "USED" : "SHORTER",
    charactersBefore: read.text.length,
    charactersAfter: text?.length ?? null,
    milliseconds: Date.now() - started,
  });
  return isUsed ? { text, failure: null } : read;
}
