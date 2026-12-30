import {
  type IPageRenderer,
  type LaneName,
  PageRefusedError,
  type RenderedPage,
} from "../domain/page-renderer.ts";
import type { Lane } from "../domain/services/lane.ts";
import { isOpenableAddress } from "../domain/services/request-address.ts";

/** How long a page of each kind may take, and the size a page may have. */
export interface OpenPageSettings
{
  readonly conversationMs: number;
  readonly siteMs: number;
  readonly maxBytes: number;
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
}

export interface OpenPageDependencies
{
  readonly lanes: Readonly<Record<LaneName, Lane>>;
  readonly renderer: IPageRenderer;
  readonly settings: OpenPageSettings;
  readonly log: (line: PageLogLine) => void;
  readonly now: () => number;
}

/**
 * Opens a public page for one caller in one lane. A lane without a free place says "busy" at once. Nothing is kept: not
 * the page, not its address, and nothing of the caller beyond the line of the log.
 */
export async function openPage(
  dependencies: OpenPageDependencies,
  caller: string,
  lane: LaneName,
  address: string,
  signal: AbortSignal,
  requestedSeconds?: number,
): Promise<OpenPageOutcome>
{
  const started = dependencies.now();
  const finish = (outcome: PageLogLine["outcome"]): void =>
    dependencies.log({ caller, lane, outcome, milliseconds: dependencies.now() - started });
  if (!isOpenableAddress(address))
  {
    finish("NOT_PUBLIC");
    return { status: "REFUSED", code: "NOT_PUBLIC", message: "The address is not a public web address" };
  }
  const release = dependencies.lanes[lane].tryTake();
  if (release === null)
  {
    finish("BUSY");
    return { status: "REFUSED", code: "BUSY", message: "There is no place for this page now" };
  }
  try
  {
    const laneMs = lane === "CONVERSATION"
      ? dependencies.settings.conversationMs
      : dependencies.settings.siteMs;
    // Whoever asks may give a page less time than its lane, never more.
    const timeoutMs = requestedSeconds === undefined ? laneMs : Math.min(laneMs, requestedSeconds * 1000);
    const page = await dependencies.renderer.render(address, {
      timeoutMs,
      maxBytes: dependencies.settings.maxBytes,
    }, signal);
    finish("OPENED");
    return { status: "OPENED", page };
  }
  catch (error)
  {
    if (error instanceof PageRefusedError)
    {
      finish(error.code);
      return { status: "REFUSED", code: error.code, message: error.message };
    }
    finish("FAILED");
    return { status: "REFUSED", code: "CANNOT_OPEN", message: "The page could not be opened" };
  }
  finally
  {
    release();
  }
}
