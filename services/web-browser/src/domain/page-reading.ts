/** Why a page was not read. */
export type PageFailure =
  | "BLOCKED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "UNSUPPORTED"
  | "TOO_LARGE"
  | "REDIRECT_LIMIT"
  | "HTTP_ERROR";

/** What the reading of a page gave. */
export interface PageReadResult
{
  /** The words of the page; null when it was not read. */
  readonly text: string | null;
  readonly failure: PageFailure | null;
}

/** The most that a page read with no browser may take, weigh and redirect. */
export interface ReadLimits
{
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly maxRedirects: number;
}
