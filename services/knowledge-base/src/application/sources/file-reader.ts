import { createHash } from "node:crypto";
import type { KnowledgeScope, PassageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import type { ClaimedSource } from "../../domain/repositories/i-knowledge-schedule.ts";
import {
  notConvertedReason,
  problemReasons,
  tooManyPagesReason,
  tooManySheetsReason,
} from "../../domain/services/problem-reasons.ts";
import {
  type PdfConversion,
  PdfConversionError,
} from "../../infrastructure/docling/docling-pdf-conversion.ts";
import { officeFileOf } from "../../infrastructure/office/office-file.ts";
import { sheetPassages, type SheetText } from "../../infrastructure/office/sheet-passages.ts";
import { pdfBlocksOf } from "../../infrastructure/pdf/pdf-markdown.ts";
import { pdfPassages, pdfTitleOf } from "../../infrastructure/pdf/pdf-passages.ts";
import { transcriptPassages } from "../../infrastructure/transcript/transcript-passages.ts";
import { FetchRefusedError, type PublicFetchResult } from "../../infrastructure/web/public-fetcher.ts";
import type { CrawlKnowledge } from "./site-crawler.ts";

/** How far the reading of one file goes. */
export interface FileLimits
{
  /** A file with more pages, or a spreadsheet with more sheets, is not read: it is a problem that says why. */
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
  /** Downloads a file the person sent, from the link the platform gave: one GET, no redirect, one host. */
  readonly fetchUpload: (link: string) => Promise<PublicFetchResult>;
  /** Null when no Docling is set up: a file is then a problem that says so, and not silence. */
  readonly convert:
    | ((
      file: Uint8Array,
      signal: AbortSignal,
      lastPage: number,
      contentType: string,
      firstPage?: number,
    ) => Promise<PdfConversion>)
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
  /** The site says the file is not there any more. */
  readonly gone?: true;
}

/** A PDF says so in its first bytes; a site that answers HTML at the address of a PDF does not. */
const pdfSignature = "%PDF-";
const signatureWindow = 1024;
const jpegSignature = Buffer.from([0xff, 0xd8, 0xff]);
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** What was said in an audio that the person sent. The application writes it down, and nothing else comes as text. */
const transcriptType = "text/plain";

/** A text has no first bytes of its own, so the storage of the application, the only one asked, says what it is. */
function isTranscript(contentType: string | null): boolean
{
  return contentType?.split(";")[0]?.trim().toLowerCase() === transcriptType;
}

/** A PDF, or a photo of a page when the person sent it, by its first bytes. Null when it is neither. */
function pagesTypeOf(body: Buffer, upload: boolean): string | null
{
  if (body.subarray(0, signatureWindow).toString("latin1").includes(pdfSignature)) return "application/pdf";
  if (!upload) return null;
  if (body.subarray(0, jpegSignature.length).equals(jpegSignature)) return "image/jpeg";
  if (body.subarray(0, pngSignature.length).equals(pngSignature)) return "image/png";
  return null;
}

/** Trying again can help only when the link or the converter was not there; a refusal of the file itself is final. */
export function isTransient(error: unknown): boolean
{
  if (!(error instanceof FetchRefusedError)) return true;
  return error.failure === "NETWORK" || error.failure === "TIMEOUT" || error.failure === "DNS"
    || (error.httpStatus !== undefined && error.httpStatus >= 500);
}

function isGone(error: unknown): boolean
{
  return error instanceof FetchRefusedError && (error.httpStatus === 404 || error.httpStatus === 410);
}

function fetchReason(error: unknown): string
{
  return error instanceof FetchRefusedError ? error.message : problemReasons.fileNotFetched;
}

function conversionReason(error: unknown): string
{
  return error instanceof PdfConversionError
    ? notConvertedReason(error.message)
    : problemReasons.fileNotRead;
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

/** Where a file is read: as a source of its own, or as one of the files that a site links to. */
export interface FileReading
{
  /** A file of a site: when its address is gone, only it stops answering, and never the rest of the site. */
  readonly inSite?: boolean;
}

/**
 * Reads one file source: fetches the file as a site's page is fetched, keeps its bytes, has Docling turn it into text,
 * and saves the text as a new version only when it changed. A file whose bytes are the same as the one kept is not
 * converted again. What was said in an audio comes as text already, and is only divided. A file that cannot be
 * fetched, is not of a kind that is read, is too long, cannot be converted or says nothing is a problem for the customer to see, and the
 * version in force keeps answering. It never throws for the file, only for the store.
 */
export async function readFileSource(
  knowledge: CrawlKnowledge,
  scope: KnowledgeScope,
  source: ClaimedSource,
  limits: FileLimits,
  dependencies: FileDependencies,
  reading: FileReading = {},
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
    return { ...(await problem(problemReasons.readingNotSetUp)), retrySoon: true };
  }
  const upload = source.uploadLink !== null;
  let fetched: PublicFetchResult;
  try
  {
    fetched = await (source.uploadLink === null
      ? dependencies.fetchFile(source.address)
      : dependencies.fetchUpload(source.uploadLink));
  }
  catch (error)
  {
    if (upload)
    {
      // Nothing to remove: a file that it replaces goes on answering. An expired link, to which the storage answers 403,
      // says so and is not tried again.
      const expired = error instanceof FetchRefusedError && error.httpStatus === 403;
      const reason = expired ? problemReasons.linkExpired : fetchReason(error);
      return { ...(await problem(reason)), retrySoon: !expired && isTransient(error) };
    }
    if (isGone(error))
    {
      // The site says the file is gone: it stops answering, as a page that is gone does. A file of a site is only not
      // seen, and stops answering when its round ends.
      if (reading.inSite !== true) await knowledge.removeUnseen(scope, source.id, [], "");
      return { ...(await problem(problemReasons.fileGone)), gone: true };
    }
    return { ...(await problem(fetchReason(error))), retrySoon: true };
  }
  if (fetched.status !== "OK") return { error: null, retrySoon: false, changed: 0, problems };
  const transcript = upload && isTranscript(fetched.contentType);
  const office = transcript ? null : officeFileOf(fetched.body);
  const contentType = transcript ? transcriptType : office?.contentType ?? pagesTypeOf(fetched.body, upload);
  if (contentType === null)
  {
    return problem(upload ? problemReasons.fileNotAccepted : problemReasons.addressNotFile);
  }
  if (office?.tooLarge === true) return problem(problemReasons.fileExpandsTooMuch);
  const bytes = new Uint8Array(fetched.body);
  const original = createHash("sha256").update(bytes).digest("hex");
  if (original === await knowledge.openOriginalHash(scope, source.id, source.address))
  {
    // The same file as the one kept: what it said is in force, and Docling is left alone.
    await knowledge.resolveProblem(scope, source.id, source.address);
    return { error: null, retrySoon: false, changed: 0, problems };
  }
  const save = async (title: string | null, passages: readonly PassageToSave[]): Promise<FileOutcome> =>
  {
    const changed = await knowledge.saveFile(scope, source.heldUntil, {
      sourceId: source.id,
      address: source.address,
      title,
      textHash: hashOfPassages(passages),
      scanned: passages.some((passage) => passage.scanned),
      passages,
      original: { contentType, content: bytes },
    });
    await knowledge.resolveProblem(scope, source.id, source.address);
    return { error: null, retrySoon: false, changed: changed ? 1 : 0, problems };
  };
  if (transcript)
  {
    const passages = transcriptPassages(fetched.body.toString("utf8"));
    return passages.length === 0 ? problem(problemReasons.fileSaysNothing) : save(null, passages);
  }
  const sheets = office?.sheets ?? null;
  if (sheets !== null && sheets.length > limits.maxPages)
  {
    return problem(tooManySheetsReason(limits.maxPages));
  }
  const sheetTexts: SheetText[] = [];
  let converted: PdfConversion | null = null;
  try
  {
    if (sheets === null)
    {
      converted = await dependencies.convert(bytes, dependencies.signal, limits.maxPages + 1, contentType);
    }
    // One sheet at a time: read together, nothing in the Markdown says where a sheet begins or what it is called.
    for (const { name, place } of sheets ?? [])
    {
      const { markdown } = await dependencies.convert(bytes, dependencies.signal, place, contentType, place);
      sheetTexts.push({ name, markdown });
    }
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
  if (converted === null)
  {
    const passages = sheetPassages(sheetTexts);
    return passages.length === 0 ? problem(problemReasons.fileSaysNothing) : save(null, passages);
  }
  const blocks = pdfBlocksOf(converted.markdown);
  const lastPage = Math.max(converted.pageCount, ...blocks.map((block) => block.page));
  if (lastPage > limits.maxPages)
  {
    return problem(tooManyPagesReason(limits.maxPages));
  }
  // A photo is always read by OCR: its text is always for the team to confirm, as a scanned page's is.
  const photo = contentType.startsWith("image/");
  const read = pdfPassages(blocks, new Set(photo ? [1] : converted.scannedPages));
  // A Word file has no pages of its own: where one ends depends on who opens it.
  const passages = photo || office !== null
    ? read.map(({ page: _none, ...passage }): PassageToSave => passage)
    : read;
  if (passages.length === 0)
  {
    return problem(
      converted.scannedPages.length > 0
        ? problemReasons.scanWithoutText
        : problemReasons.fileSaysNothing,
    );
  }
  return save(pdfTitleOf(blocks), passages);
}
