import { createHash } from "node:crypto";
import type { KnowledgeScope, PassageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import type { ClaimedSource } from "../../domain/repositories/i-knowledge-schedule.ts";
import {
  type PdfConversion,
  PdfConversionError,
} from "../../infrastructure/docling/docling-pdf-conversion.ts";
import { pdfBlocksOf } from "../../infrastructure/pdf/pdf-markdown.ts";
import { pdfPassages, pdfTitleOf } from "../../infrastructure/pdf/pdf-passages.ts";
import { FetchRefusedError, type PublicFetchResult } from "../../infrastructure/web/public-fetcher.ts";
import type { CrawlKnowledge } from "./site-crawler.ts";

/** How far the reading of one file goes. */
export interface FileLimits
{
  /** A file with more pages is not read: it is a problem that says why. */
  readonly maxPages: number;
}

/** The right to convert a file: held while one is converted and during the pause that follows. */
export interface ConversionLease
{
  release(): Promise<void>;
}

/** Docling converts one file at a time, whatever the number of `check` processes: whoever holds the lock converts. */
export interface ConversionLock
{
  /** The lease when the lock was free, or null at once when another process holds it: it is never waited for. */
  tryAcquire(): Promise<ConversionLease | null>;
}

/** What the reading of a file does with the world: the web and the converter; a test gives its own. */
export interface FileDependencies
{
  readonly fetchFile: (address: string) => Promise<PublicFetchResult>;
  /** Null when no Docling is set up: a file is then a problem that says so, and not silence. */
  readonly convert:
    | ((pdf: Uint8Array, signal: AbortSignal, lastPage: number) => Promise<PdfConversion>)
    | null;
  readonly signal: AbortSignal;
  /** Keeps two processes from converting at once. */
  readonly lock: ConversionLock;
}

/** What one reading of a file did. */
export interface FileOutcome
{
  /** Why the file was not read, or null. */
  readonly error: string | null;
  /** Trying again soon is worth it: the site or the converter was not there, and the file may be fine. */
  readonly retrySoon: boolean;
  readonly changed: number;
  readonly problems: number;
}

/** A PDF says so in its first bytes; a site that answers HTML at the address of a PDF does not. */
const pdfSignature = "%PDF-";
const signatureWindow = 1024;

function isGone(error: unknown): boolean
{
  return error instanceof FetchRefusedError && (error.httpStatus === 404 || error.httpStatus === 410);
}

function fetchReason(error: unknown): string
{
  return error instanceof FetchRefusedError ? error.message : "The file could not be fetched";
}

function conversionReason(error: unknown): string
{
  return error instanceof PdfConversionError
    ? `The file could not be read: ${error.message}`
    : "The file could not be read";
}

function hashOfPassages(passages: readonly PassageToSave[]): string
{
  const hash = createHash("sha256");
  for (const passage of passages)
  {
    hash.update(passage.path).update("\u0000").update(passage.text).update("\u0000");
  }
  return hash.digest("hex");
}

/**
 * Reads one file source: fetches the PDF as a site's page is fetched, keeps its bytes, has Docling turn it into text,
 * and saves the text as a new version only when it changed. A file whose bytes are the same as the one kept is not
 * converted again. A file that cannot be fetched, is not a PDF, is too long, cannot be converted or says nothing is a
 * problem for the customer to see, and the version in force keeps answering. It never throws for the file, only for
 * the store.
 */
export async function readFileSource(
  knowledge: CrawlKnowledge,
  scope: KnowledgeScope,
  source: ClaimedSource,
  limits: FileLimits,
  dependencies: FileDependencies,
): Promise<FileOutcome>
{
  let problems = 0;
  const problem = async (reason: string): Promise<FileOutcome> =>
  {
    problems += 1;
    await knowledge.recordProblem(scope, source.id, source.address, reason);
    return { error: reason, retrySoon: false, changed: 0, problems };
  };
  if (dependencies.convert === null)
  {
    return { ...(await problem("PDF reading is not set up in this service")), retrySoon: true };
  }
  let fetched: PublicFetchResult;
  try
  {
    fetched = await dependencies.fetchFile(source.address);
  }
  catch (error)
  {
    if (isGone(error))
    {
      // The site says the file is gone: it stops answering, as a page that is gone does.
      await knowledge.removeUnseen(scope, source.id, [], "");
      return problem("The file is not there any more");
    }
    return { ...(await problem(fetchReason(error))), retrySoon: true };
  }
  if (fetched.status !== "OK") return { error: null, retrySoon: false, changed: 0, problems };
  const head = fetched.body.subarray(0, signatureWindow).toString("latin1");
  if (!head.includes(pdfSignature)) return problem("The address did not give a PDF file");
  const bytes = new Uint8Array(fetched.body);
  const original = createHash("sha256").update(bytes).digest("hex");
  if (original === await knowledge.openOriginalHash(scope, source.id, source.address))
  {
    // The same file as the one kept: what it said is in force, and Docling is left alone.
    await knowledge.resolveProblem(scope, source.id, source.address);
    return { error: null, retrySoon: false, changed: 0, problems };
  }
  let converted: PdfConversion;
  try
  {
    converted = await dependencies.convert(bytes, dependencies.signal, limits.maxPages + 1);
  }
  catch (error)
  {
    if (dependencies.signal.aborted)
    {
      return { error: "The check was stopped before it finished", retrySoon: true, changed: 0, problems };
    }
    return {
      ...(await problem(conversionReason(error))),
      retrySoon: error instanceof PdfConversionError && error.isAway,
    };
  }
  const blocks = pdfBlocksOf(converted.markdown);
  const lastPage = Math.max(converted.pageCount, ...blocks.map((block) => block.page));
  if (lastPage > limits.maxPages)
  {
    return problem(`The file has more than ${String(limits.maxPages)} pages, which is the most that is read`);
  }
  const passages = pdfPassages(blocks, new Set(converted.scannedPages));
  if (passages.length === 0)
  {
    return problem(
      converted.scannedPages.length > 0
        ? "The file is a scan and no text could be read from it"
        : "The file says nothing a reader can use",
    );
  }
  const saved = await knowledge.saveVersion(scope, {
    sourceId: source.id,
    address: source.address,
    title: pdfTitleOf(blocks),
    textHash: hashOfPassages(passages),
    scanned: passages.some((passage) => passage.scanned),
    passages,
    original: { contentType: "application/pdf", content: bytes },
  });
  await knowledge.resolveProblem(scope, source.id, source.address);
  return { error: null, retrySoon: false, changed: saved.changed ? 1 : 0, problems };
}
