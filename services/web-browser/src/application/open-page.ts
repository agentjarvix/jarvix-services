import {
  type IPageRenderer,
  type LaneName,
  PageRefusedError,
  type RenderedPage,
} from "../domain/page-renderer.ts";
import type { PlaceOwner } from "../domain/repositories/i-browser-line.ts";
import { isOpenableAddress } from "../domain/services/request-address.ts";
import type { PlacesInLine } from "./places-in-line.ts";

/** How long a page of each kind may take, and the size a page may have. */
export interface OpenPageSettings
{
  readonly conversationMs: number;
  readonly siteMs: number;
  readonly maxBytes: number;
}

/** The times that whoever asks may set for one page, each only shorter than its lane's. */
export interface PageTimes
{
  /** The most that the page may take. */
  readonly seconds?: number | undefined;
  /** The most that it may wait for a place; with 0 it is told "busy" unless one is free now. */
  readonly waitSeconds?: number | undefined;
}

/** A page that was opened. */
export interface PageOpened
{
  readonly status: "OPENED";
  readonly page: RenderedPage;
}

/** A page that was not given, and why. */
export interface PageNotOpened
{
  readonly status: "REFUSED";
  readonly code: PageRefusedError["code"];
  readonly message: string;
}

/** What a call to open a page is told. */
export type OpenPageOutcome = PageOpened | PageNotOpened;

/** One line for each page, without its address or its content: who asked, which lane, how long, and how it ended. */
export interface PageLogLine
{
  readonly caller: string;
  readonly lane: LaneName;
  readonly outcome: "OPENED" | PageRefusedError["code"] | "FAILED";
  readonly milliseconds: number;
  /** How much of that was in the line. */
  readonly waitedMilliseconds: number;
  /** How long the place was held, by the clock of the database. */
  readonly machineSeconds?: number;
}

export interface OpenPageDependencies
{
  readonly places: PlacesInLine;
  readonly renderer: IPageRenderer;
  readonly settings: OpenPageSettings;
  readonly log: (line: PageLogLine) => void;
  readonly now: () => number;
}

/**
 * Opens a public page for one caller in one lane. With no free place it waits in the line, no longer than the time of its
 * lane or what whoever asked allows, and says "busy" when that passes. A conversation has one time for waiting and opening
 * together, as a person is waiting; the reading of a site has its whole time from its turn on, so that a slow line is
 * never told as a slow page. Nothing is kept of the page or its address.
 */
export async function openPage(
  dependencies: OpenPageDependencies,
  owner: PlaceOwner,
  lane: LaneName,
  address: string,
  signal: AbortSignal,
  { seconds, waitSeconds }: PageTimes = {},
): Promise<OpenPageOutcome>
{
  const started = dependencies.now();
  let waited = 0;
  const finish = (outcome: PageLogLine["outcome"], machineSeconds: number | null = null): void =>
    dependencies.log({
      caller: owner.clientId,
      lane,
      outcome,
      milliseconds: dependencies.now() - started,
      waitedMilliseconds: waited,
      ...(machineSeconds === null ? {} : { machineSeconds }),
    });
  if (!isOpenableAddress(address))
  {
    finish("NOT_PUBLIC");
    return { status: "REFUSED", code: "NOT_PUBLIC", message: "The address is not a public web address" };
  }
  const laneMs = lane === "CONVERSATION"
    ? dependencies.settings.conversationMs
    : dependencies.settings.siteMs;
  // Whoever asks may give a page less time than its lane, never more.
  const pageMs = seconds === undefined ? laneMs : Math.min(laneMs, seconds * 1000);
  const waitMs = waitSeconds === undefined ? pageMs : Math.min(pageMs, waitSeconds * 1000);
  const place = await dependencies.places.ask({ kind: lane, owner, waitMs }, signal);
  waited = dependencies.now() - started;
  if (place === null)
  {
    finish("BUSY");
    return { status: "REFUSED", code: "BUSY", message: "There was no place for this page in its time" };
  }
  let outcome: PageLogLine["outcome"] = "OPENED";
  try
  {
    const page = await dependencies.renderer.render(address, {
      timeoutMs: lane === "CONVERSATION" ? Math.max(1, pageMs - waited) : pageMs,
      maxBytes: dependencies.settings.maxBytes,
    }, signal);
    return { status: "OPENED", page };
  }
  catch (error)
  {
    if (error instanceof PageRefusedError)
    {
      outcome = error.code;
      return { status: "REFUSED", code: error.code, message: error.message };
    }
    outcome = "FAILED";
    return { status: "REFUSED", code: "CANNOT_OPEN", message: "The page could not be opened" };
  }
  finally
  {
    finish(outcome, await dependencies.places.free(place.id));
  }
}
