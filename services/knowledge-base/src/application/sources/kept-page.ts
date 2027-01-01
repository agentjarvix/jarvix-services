import { SourceNotReadHereError } from "../../domain/exceptions/source-not-read-here-error.ts";
import type { KnowledgeScope } from "../../domain/repositories/i-knowledge-repository.ts";
import type { ClaimedSource } from "../../domain/repositories/i-knowledge-schedule.ts";
import { problemReasons } from "../../domain/services/problem-reasons.ts";
import { BrowserNotAvailableError } from "../../infrastructure/web/browser-page-fetch.ts";
import { decodeHtml } from "../../infrastructure/web/html-decoder.ts";
import {
  footerVersion,
  pageVersion,
  type ReadPage,
  readPage,
} from "../../infrastructure/web/html-page-reader.ts";
import type { FetchedBody, PublicFetchResult } from "../../infrastructure/web/public-fetcher.ts";
import { type FileOutcome, isTransient } from "./file-reader.ts";
import {
  charactersOf,
  type CrawlDependencies,
  type CrawlKnowledge,
  failureReason,
  htmlTypes,
  sparsePageCharacters,
} from "./site-crawler.ts";

interface DrawnPage
{
  readonly read: ReadPage;
  /** The browser was full or away, so what was read may not be all that the page says. */
  readonly browserAway: boolean;
}

/** The page as it came or, when it came almost empty, as the browser draws it, if that says more. */
async function drawnWhenSparse(
  scope: KnowledgeScope,
  source: ClaimedSource,
  page: FetchedBody,
  renderPage: CrawlDependencies["renderPage"],
): Promise<DrawnPage>
{
  const read = readPage(decodeHtml(page.body, page.contentType), source.language);
  if (renderPage === null || charactersOf(read) >= sparsePageCharacters) return { read, browserAway: false };
  try
  {
    const drawn = await renderPage(scope, page.finalUrl);
    if (drawn.status !== "OK") return { read, browserAway: false };
    const seen = readPage(decodeHtml(drawn.body, drawn.contentType), source.language);
    return { read: charactersOf(seen) > charactersOf(read) ? seen : read, browserAway: false };
  }
  catch (error)
  {
    // Any other failure is of the drawing: the page that came the simple way is what there is.
    return { read, browserAway: error instanceof BrowserNotAvailableError };
  }
}

/**
 * Reads the one page of a link that a person, or a group, asked to keep: no other page that it links to. It is kept by
 * the address they wrote, which is how they know it. A page that cannot be read is a problem that says why, and it never
 * throws for the page, only for the store.
 */
export async function readKeptPage(
  knowledge: CrawlKnowledge,
  scope: KnowledgeScope,
  source: ClaimedSource,
  dependencies: CrawlDependencies,
): Promise<FileOutcome>
{
  const problem = async (reason: string, retrySoon = false): Promise<FileOutcome> =>
  {
    await knowledge.recordProblem(scope, source.id, source.address, reason);
    return { error: reason, retrySoon, changed: 0, problems: 1 };
  };
  try
  {
    let page: PublicFetchResult;
    try
    {
      page = await dependencies.fetchPage(source.address);
    }
    catch (error)
    {
      return await problem(failureReason(error), isTransient(error));
    }
    if (page.status !== "OK" || (page.contentType !== null && !htmlTypes.test(page.contentType)))
    {
      return await problem(problemReasons.addressNotPage);
    }
    let drawn: DrawnPage;
    try
    {
      drawn = await drawnWhenSparse(scope, source, page, dependencies.renderPage);
    }
    catch (error)
    {
      return await problem(failureReason(error));
    }
    const { browserAway, read } = drawn;
    const version = pageVersion(source.id, source.address, read);
    if (version === null) return await problem(problemReasons.pageSaysNothing, browserAway);
    const saved = await knowledge.saveVersion(scope, version);
    if (read.footer !== null)
    {
      await knowledge.saveVersion(
        scope,
        footerVersion(source.id, new URL(page.finalUrl).origin, read.footer),
      );
    }
    await knowledge.resolveProblem(scope, source.id, source.address);
    return { error: null, retrySoon: browserAway, changed: saved.changed ? 1 : 0, problems: 0 };
  }
  catch (error)
  {
    // Forgotten while it was being read: nothing of it is kept.
    if (error instanceof SourceNotReadHereError)
    {
      return { error: null, retrySoon: false, changed: 0, problems: 0 };
    }
    throw error;
  }
}
