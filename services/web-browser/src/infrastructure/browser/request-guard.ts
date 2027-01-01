import type { Browser } from "playwright-core";
import { listedNames } from "./browser-name.ts";

/** One header of a request. */
interface Header
{
  readonly name: string;
  readonly value: string;
}

/** What is told to the browser of the headers of a request: nothing when it may go as it is. */
interface CorrectedHeaders
{
  readonly headers?: Header[];
}

/**
 * The headers to send in place of the browser's own, only when a name in them was corrected: what is given here replaces
 * the whole list, so any other request goes out exactly as the browser made it.
 */
function correctedHeaders(headers: Readonly<Record<string, string>>): CorrectedHeaders
{
  const corrected = Object.entries(headers).map(([name, value]) => ({
    name,
    value: listedNames(name, value),
  }));
  return corrected.some(({ name, value }) => value !== headers[name]) ? { headers: corrected } : {};
}

/**
 * Refuses, before anything connects, every request of the browser to an address that is not allowed. It stands in the
 * browser itself, so it sees each hop of a redirect, which the routes of Playwright do not (they see only the first
 * address), and also what a frame of another site or a worker asks for. It is on before the first page is opened, and a
 * browser where it cannot be put on is not used. As it sees every request, it is also where the names that the browser lists
 * are corrected.
 */
export async function guardRequests(browser: Browser, isAllowed: (address: string) => boolean): Promise<void>
{
  const session = await browser.newBrowserCDPSession();
  session.on("Fetch.requestPaused", ({ request, requestId }) =>
  {
    const answered = isAllowed(request.url)
      ? session.send("Fetch.continueRequest", { requestId, ...correctedHeaders(request.headers) })
      : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    // The page that asked may be gone already.
    answered.catch(() => undefined);
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
}
