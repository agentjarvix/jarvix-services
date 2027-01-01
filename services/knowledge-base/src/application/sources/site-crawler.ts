import type { SourceLanguage } from "../../domain/entities/passage.ts";
import { SourceNotReadHereError } from "../../domain/exceptions/source-not-read-here-error.ts";
import type {
  IKnowledgeRepository,
  KnowledgeScope,
} from "../../domain/repositories/i-knowledge-repository.ts";
import type {
  ClaimedSource,
  IKnowledgeSchedule,
  RoundAddress,
} from "../../domain/repositories/i-knowledge-schedule.ts";
import {
  groupStoppedReason,
  problemReasons,
  roundFullReason,
} from "../../domain/services/problem-reasons.ts";
import {
  followedAddress,
  groupKeyOf,
  insideScope,
  linkedFileAddress,
  requestedAddress,
  scopeOfStart,
  siteFileGroup,
  type SiteScope,
} from "../../domain/services/site-addresses.ts";
import { BrowserNotAvailableError } from "../../infrastructure/web/browser-page-fetch.ts";
import { decodeHtml } from "../../infrastructure/web/html-decoder.ts";
import {
  footerVersion,
  pageVersion,
  type ReadPage,
  readPage,
} from "../../infrastructure/web/html-page-reader.ts";
import { FetchRefusedError, type PublicFetchResult } from "../../infrastructure/web/public-fetcher.ts";

/** How far one check of a site goes, so that a big or endless site is read little by little and never all at once. */
export interface CrawlLimits
{
  readonly maxPages: number;
  /** After this the check stops where it is and says it did not finish. */
  readonly deadlineMs: number;
  /** The wait between one request and the next to the site. */
  readonly pauseMs: number;
  /** The most addresses one round of the site holds; a site with more is read as far as this and says so. */
  readonly roundMax: number;
  /** A kind of page is left after this many pages in a row that brought no new text. */
  readonly groupIdlePages: number;
  /** A page brings new text when at least this many characters of it are said by no other page of the site. */
  readonly newTextCharacters: number;
  /** The PDF, Word and Excel files that the pages link to are queued, to be read by the files' lane; false when files are not read at all. */
  readonly linkFiles: boolean;
}

/** What a check does with the world: the web, the clock and waiting; a test gives its own. */
export interface CrawlDependencies
{
  readonly fetchPage: (address: string) => Promise<PublicFetchResult>;
  /**
   * The page as the Web Browser draws it, for a site that comes almost empty the simple way; null when this process
   * has no browser, and then every page is read the simple way.
   */
  readonly renderPage: ((scope: KnowledgeScope, address: string) => Promise<PublicFetchResult>) | null;
  readonly pause: (milliseconds: number) => Promise<void>;
  readonly now: () => number;
  readonly stopped: () => boolean;
}

/** What a check of a site did. */
export interface CrawlOutcome
{
  /** Every page that was linked was read or tried, in this check and the ones before it: only then may a page that is not seen any more stop answering. */
  readonly complete: boolean;
  /** The check stopped for its size or its time and the round has addresses left: it goes on at the next check, soon. */
  readonly resume: boolean;
  /** Why the check did not read everything, or null. */
  readonly error: string | null;
  /** The start page could not be read at all, so trying again soon is worth it. */
  readonly startFailed: boolean;
  /** This check began a round: what was said of a limit of the last one is over. */
  readonly newRound: boolean;
  readonly pages: number;
  readonly changed: number;
  readonly problems: number;
  /** The address of the footer document of the site. */
  readonly footerAddress: string | null;
}

export const htmlTypes = /html/iu;

/** A page whose passages hold fewer characters than this came almost empty: its content is drawn by script. */
export const sparsePageCharacters = 200;

export function charactersOf(read: ReadPage): number
{
  return read.passages.reduce((total, passage) => total + passage.text.length, 0);
}

/** The site answered that the page does not exist any more. */
function isGone(error: unknown): boolean
{
  return error instanceof FetchRefusedError && (error.httpStatus === 404 || error.httpStatus === 410);
}

/** Why a page was not read, for the person to see. */
export function failureReason(error: unknown): string
{
  if (error instanceof FetchRefusedError || error instanceof BrowserNotAvailableError) return error.message;
  if (error instanceof RangeError) return problemReasons.pageTooNested;
  return problemReasons.pageNotRead;
}

/** What the browser draws at an address, read; null when the browser could not give it. A failure here is never the page's. */
async function drawnRead(
  render: (address: string) => Promise<PublicFetchResult>,
  address: string,
  language: SourceLanguage,
): Promise<ReadPage | null>
{
  try
  {
    const drawn = await render(address);
    if (drawn.status !== "OK") return null;
    return readPage(decodeHtml(drawn.body, drawn.contentType), language);
  }
  catch
  {
    return null;
  }
}

/** The knowledge a check reads and writes. */
export type CrawlKnowledge = IKnowledgeRepository & IKnowledgeSchedule;

/**
 * Reads one site: from its address, only the pages inside the directory of the start page and on its origin after
 * redirects, one request at a time, taking turns between the kinds of page. Where it has come to is kept as a round, so
 * that a site bigger than one check is read to its end over several. What each page says is compared by its text and
 * kept as a new version only when it changed. A page that cannot be read or says nothing is a problem for the customer to see, and the version
 * in force keeps answering. It never throws for a page, only for the store.
 */
export async function crawlSite(
  knowledge: CrawlKnowledge,
  scope: KnowledgeScope,
  source: ClaimedSource,
  limits: CrawlLimits,
  dependencies: CrawlDependencies,
): Promise<CrawlOutcome>
{
  const started = dependencies.now();
  let pages = 0;
  let changed = 0;
  let problems = 0;
  const problem = async (address: string, reason: string): Promise<void> =>
  {
    problems += 1;
    await knowledge.recordProblem(scope, source.id, address, reason);
  };

  // A site that needed the browser once goes straight to it; one that has not is read the simple way.
  const { renderPage } = dependencies;
  let usingBrowser = source.needsBrowser && renderPage !== null;
  const load = (address: string): Promise<PublicFetchResult> =>
    usingBrowser && renderPage !== null
      ? renderPage(scope, address)
      : dependencies.fetchPage(address);

  let first: PublicFetchResult;
  try
  {
    first = await load(source.address);
  }
  catch (error)
  {
    const reason = failureReason(error);
    // The browser being full or away is not the site's problem: nothing is recorded, what the site said stays, and the
    // site comes back soon, as when it is slow to answer.
    if (!(error instanceof BrowserNotAvailableError)) await problem(source.address, reason);
    return {
      complete: false,
      resume: false,
      error: reason,
      startFailed: true,
      newRound: false,
      pages: 0,
      changed: 0,
      problems,
      footerAddress: null,
    };
  }
  const siteScope: SiteScope | null = first.status === "OK" ? scopeOfStart(first.finalUrl) : null;
  if (siteScope === null)
  {
    const reason = problemReasons.addressNotPage;
    await problem(source.address, reason);
    return {
      complete: false,
      resume: false,
      error: reason,
      startFailed: true,
      newRound: false,
      pages: 0,
      changed: 0,
      problems,
      footerAddress: null,
    };
  }
  const startAddress = requestedAddress(first.finalUrl) ?? first.finalUrl;
  const footerAddress = `${siteScope.origin}#footer`;
  // Where the reading has come to is kept between checks: a site bigger than one check is read to its end over several,
  // and what was read stays read until the round ends.
  const newRound = await knowledge.beginRound(scope, source.id, {
    address: startAddress,
    groupKey: groupKeyOf(startAddress),
    depth: 0,
  });
  let complete = true;
  let resume = false;
  let error: string | null = null;
  let prefetched: PublicFetchResult | null = first;
  const done = new Set<string>();
  const announced = new Set<string>();
  let roundFull = false;
  const stopIdleGroup = async (groupKey: string): Promise<void> =>
  {
    if (
      announced.has(groupKey) || !await knowledge.groupIdle(scope, source.id, groupKey, limits.groupIdlePages)
    ) return;
    announced.add(groupKey);
    await problem(groupKey, groupStoppedReason(groupKey, limits.groupIdlePages));
  };

  for (;;)
  {
    if (dependencies.stopped())
    {
      complete = false;
      error = "The check was stopped before it finished";
      break;
    }
    const row = await knowledge.nextAddress(scope, source.id, limits.groupIdlePages);
    if (row === null) break;
    if (pages >= limits.maxPages || dependencies.now() - started > limits.deadlineMs)
    {
      // Not an error: the next check goes on from here, soon.
      complete = false;
      resume = true;
      break;
    }
    const address = row.address;
    let result: PublicFetchResult;
    if (prefetched !== null && address === startAddress)
    {
      result = prefetched;
    }
    else
    {
      await dependencies.pause(limits.pauseMs);
      try
      {
        result = await load(address);
      }
      catch (failure)
      {
        if (failure instanceof BrowserNotAvailableError)
        {
          // The rest of the site is read at the next check; what it said before keeps answering.
          complete = false;
          error = failureReason(failure);
          break;
        }
        // A page that fails for a while is still there: what it said keeps answering. A page the site says is gone
        // (404 or 410) is not seen, so that a complete round stops answering with it though it is still linked.
        await knowledge.markRead(scope, source.id, address, !isGone(failure), false);
        await problem(address, failureReason(failure));
        await stopIdleGroup(row.groupKey);
        continue;
      }
    }
    prefetched = null;
    pages += 1;
    if (result.status !== "OK")
    {
      // The site says the page has not changed: it is there, and what it said keeps answering.
      await knowledge.markRead(scope, source.id, address, true, null);
      continue;
    }
    const kept = requestedAddress(result.finalUrl);
    if (kept === null || !insideScope(kept, siteScope))
    {
      await knowledge.markRead(scope, source.id, address, false, false);
      continue;
    }
    // A page reached by two addresses is read once, under the address it ends at.
    if (kept !== address)
    {
      if (done.has(kept) || await knowledge.readInRound(scope, source.id, kept))
      {
        await knowledge.markRead(scope, source.id, address, true, null);
        continue;
      }
      await knowledge.markReached(scope, source.id, kept, groupKeyOf(kept), row.depth);
    }
    done.add(kept);
    if (result.contentType !== null && !htmlTypes.test(result.contentType))
    {
      await knowledge.markRead(scope, source.id, address, true, null);
      continue;
    }
    let seen = true;
    let broughtNew = false;
    try
    {
      let read = readPage(decodeHtml(result.body, result.contentType), source.language);
      if (!usingBrowser && renderPage !== null && charactersOf(read) < sparsePageCharacters)
      {
        // Almost empty the simple way: the browser draws it, and the drawn text is used for this page when it gives more.
        // The site is marked only when the browser took the page past the threshold, so that a page that is short by
        // itself does not send its whole site to the browser.
        const drawn = await drawnRead((page) => renderPage(scope, page), result.finalUrl, source.language);
        if (drawn !== null && charactersOf(drawn) > charactersOf(read))
        {
          read = drawn;
          if (charactersOf(drawn) >= sparsePageCharacters)
          {
            usingBrowser = true;
            await knowledge.markNeedsBrowser(scope, source.id);
          }
        }
      }
      const version = pageVersion(source.id, kept, read);
      if (version === null)
      {
        await problem(kept, problemReasons.pageSaysNothing);
      }
      else if (await knowledge.twinOf(scope, source.id, version.textHash, kept) === null)
      {
        const saved = await knowledge.saveVersion(scope, version);
        if (saved.changed) changed += 1;
        await knowledge.resolveProblem(scope, source.id, kept);
        broughtNew = await knowledge.newText(scope, source.id, kept) >= limits.newTextCharacters;
        // A kind of page that was left in an earlier round and now says something new is followed again: what was said of it is over.
        if (broughtNew) await knowledge.resolveProblem(scope, source.id, row.groupKey);
      }
      else seen = false;
      if (address === startAddress && read.footer !== null)
      {
        await knowledge.saveVersion(scope, footerVersion(source.id, siteScope.origin, read.footer));
      }
      const found: RoundAddress[] = [];
      for (const href of read.hrefs)
      {
        const next = followedAddress(href, result.finalUrl, siteScope);
        if (next !== null)
        {
          found.push({ address: next, groupKey: groupKeyOf(next), depth: row.depth + 1 });
          continue;
        }
        const file = limits.linkFiles ? linkedFileAddress(href, result.finalUrl, siteScope) : null;
        if (file !== null) found.push({ address: file, groupKey: siteFileGroup, depth: row.depth + 1 });
      }
      const refused = await knowledge.queueAddresses(scope, source.id, found, limits.roundMax);
      if (refused > 0 && !roundFull)
      {
        roundFull = true;
        await problem(siteScope.origin, roundFullReason(limits.roundMax));
      }
    }
    catch (failure)
    {
      if (failure instanceof SourceNotReadHereError)
      {
        // Removed, or read by the platform from now on: the rest is not of this check any more.
        complete = false;
        break;
      }
      await problem(kept, failureReason(failure));
    }
    await knowledge.markRead(scope, source.id, address, seen, broughtNew);
    if (!broughtNew) await stopIdleGroup(row.groupKey);
  }
  return {
    complete,
    resume,
    error,
    startFailed: false,
    newRound,
    pages,
    changed,
    problems,
    footerAddress,
  };
}
