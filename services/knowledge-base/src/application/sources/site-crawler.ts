import type {
  IKnowledgeRepository,
  KnowledgeScope,
} from "../../domain/repositories/i-knowledge-repository.ts";
import type { ClaimedSource, IKnowledgeSchedule } from "../../domain/repositories/i-knowledge-schedule.ts";
import {
  followedAddress,
  insideScope,
  pageAddress,
  scopeOfStart,
  type SiteScope,
} from "../../domain/services/site-addresses.ts";
import { decodeHtml } from "../../infrastructure/web/html-decoder.ts";
import { footerVersion, pageVersion, readPage } from "../../infrastructure/web/html-page-reader.ts";
import { FetchRefusedError, type PublicFetchResult } from "../../infrastructure/web/public-fetcher.ts";

/** How far one check of a site goes, so that a big or endless site is read little by little and never all at once. */
export interface CrawlLimits
{
  readonly maxPages: number;
  /** After this the check stops where it is and says it did not finish. */
  readonly deadlineMs: number;
  /** The wait between one request and the next to the site. */
  readonly pauseMs: number;
}

/** What a check does with the world: the web, the clock and waiting; a test gives its own. */
export interface CrawlDependencies
{
  readonly fetchPage: (address: string) => Promise<PublicFetchResult>;
  readonly pause: (milliseconds: number) => Promise<void>;
  readonly now: () => number;
  readonly stopped: () => boolean;
}

/** What a check of a site did. */
export interface CrawlOutcome
{
  /** Every page that was linked was read or tried: only then may a page that is not seen any more stop answering. */
  readonly complete: boolean;
  /** Why the check did not read everything, or null. */
  readonly error: string | null;
  /** The start page could not be read at all, so trying again soon is worth it. */
  readonly startFailed: boolean;
  /** The addresses of the pages that are still there, read or not. */
  readonly seen: readonly string[];
  readonly pages: number;
  readonly changed: number;
  readonly problems: number;
  /** The address of the footer document of the site. */
  readonly footerAddress: string | null;
}

const htmlTypes = /html/iu;

/** The site answered that the page does not exist any more. */
function isGone(error: unknown): boolean
{
  return error instanceof FetchRefusedError && (error.httpStatus === 404 || error.httpStatus === 410);
}

function failureReason(error: unknown): string
{
  if (error instanceof FetchRefusedError) return error.message;
  if (error instanceof RangeError) return "The page is too deeply nested to be read";
  return "The page could not be read";
}

/** The knowledge a check reads and writes. */
export type CrawlKnowledge = IKnowledgeRepository & IKnowledgeSchedule;

/**
 * Reads one site: from its address, breadth first, only the pages inside the directory of the start page and on its
 * origin after redirects, one request at a time. What each page says is compared by its text and kept as a new version
 * only when it changed. A page that cannot be read or says nothing is a problem for the customer to see, and the version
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
  const seen = new Set<string>();
  const savedHashes = new Map<string, string>();
  const done = new Set<string>();
  let pages = 0;
  let changed = 0;
  let problems = 0;
  const problem = async (address: string, reason: string): Promise<void> =>
  {
    problems += 1;
    await knowledge.recordProblem(scope, source.id, address, reason);
  };

  let first: PublicFetchResult;
  try
  {
    first = await dependencies.fetchPage(source.address);
  }
  catch (error)
  {
    const reason = failureReason(error);
    await problem(source.address, reason);
    return {
      complete: false,
      error: reason,
      startFailed: true,
      seen: [],
      pages: 0,
      changed: 0,
      problems,
      footerAddress: null,
    };
  }
  const siteScope: SiteScope | null = first.status === "OK" ? scopeOfStart(first.finalUrl) : null;
  if (siteScope === null)
  {
    const reason = "The address did not give a page";
    await problem(source.address, reason);
    return {
      complete: false,
      error: reason,
      startFailed: true,
      seen: [],
      pages: 0,
      changed: 0,
      problems,
      footerAddress: null,
    };
  }
  const startAddress = pageAddress(first.finalUrl) ?? first.finalUrl;
  const footerAddress = `${siteScope.origin}#footer`;
  const queued = new Set<string>([startAddress]);
  const queue: string[] = [startAddress];
  let complete = true;
  let error: string | null = null;
  let prefetched: PublicFetchResult | null = first;

  for (let address = queue.shift(); address !== undefined; address = queue.shift())
  {
    if (dependencies.stopped())
    {
      complete = false;
      error = "The check was stopped before it finished";
      break;
    }
    if (pages >= limits.maxPages)
    {
      complete = false;
      error = `Stopped after ${String(limits.maxPages)} pages: the rest of the site was not read`;
      break;
    }
    if (dependencies.now() - started > limits.deadlineMs)
    {
      complete = false;
      error = "The check ran out of time: the rest of the site was not read";
      break;
    }
    let result: PublicFetchResult;
    if (prefetched !== null)
    {
      result = prefetched;
      prefetched = null;
    }
    else
    {
      await dependencies.pause(limits.pauseMs);
      try
      {
        result = await dependencies.fetchPage(address);
      }
      catch (failure)
      {
        // A page that fails for a while is still there: what it said keeps answering. A page the site says is gone
        // (404 or 410) is not seen, so that a complete check stops answering with it though it is still linked.
        if (!isGone(failure)) seen.add(address);
        await problem(address, failureReason(failure));
        continue;
      }
    }
    pages += 1;
    if (result.status !== "OK")
    {
      // The site says the page has not changed: it is there, and what it said keeps answering.
      seen.add(address);
      continue;
    }
    const kept = pageAddress(result.finalUrl);
    if (kept === null || !insideScope(kept, siteScope)) continue;
    seen.add(address);
    // A page reached by two addresses is read once, under the address it ends at.
    if (done.has(kept)) continue;
    done.add(kept);
    seen.add(kept);
    if (result.contentType !== null && !htmlTypes.test(result.contentType)) continue;
    try
    {
      const read = readPage(decodeHtml(result.body, result.contentType), source.language);
      const version = pageVersion(source.id, kept, read);
      if (version === null)
      {
        await problem(kept, "The page says nothing a reader can use");
      }
      else
      {
        const twin = savedHashes.get(version.textHash);
        if (twin === undefined || twin === kept)
        {
          savedHashes.set(version.textHash, kept);
          const saved = await knowledge.saveVersion(scope, version);
          if (saved.changed) changed += 1;
          await knowledge.resolveProblem(scope, source.id, kept);
        }
        else seen.delete(kept);
      }
      if (address === startAddress && read.footer !== null)
      {
        await knowledge.saveVersion(scope, footerVersion(source.id, siteScope.origin, read.footer));
      }
      for (const href of read.hrefs)
      {
        const next = followedAddress(href, result.finalUrl, siteScope);
        if (next === null || queued.has(next)) continue;
        queued.add(next);
        queue.push(next);
      }
    }
    catch (failure)
    {
      await problem(kept, failureReason(failure));
    }
  }
  return { complete, error, startFailed: false, seen: [...seen], pages, changed, problems, footerAddress };
}
