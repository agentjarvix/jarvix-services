import type { KnowledgeScope } from "../../domain/repositories/i-knowledge-repository.ts";
import type { ClaimedSource } from "../../domain/repositories/i-knowledge-schedule.ts";
import { filesLeftOutReason } from "../../domain/services/problem-reasons.ts";
import { type FileDependencies, type FileLimits, readFileSource } from "./file-reader.ts";
import type { CrawlDependencies, CrawlKnowledge } from "./site-crawler.ts";

/** What the reading of the files that a site links to is bounded by. */
export interface SiteFileLimits
{
  /** The most files of one round that are read; the rest are not, and a problem says how many. */
  readonly max: number;
  readonly file: FileLimits;
  /** The wait between one request to the site and the next. */
  readonly pauseMs: number;
  /** The wait after a file has been converted, with Docling's lock still held. */
  readonly conversionPauseMs: number;
  /** When this check must stop, by the clock of the dependencies. */
  readonly stopAt: number;
}

/** The address that a site's problem of files left out is kept under: no page has an address that ends in `#files`. */
export function filesProblemAddress(source: ClaimedSource): string
{
  return `${source.address}#files`;
}

/** A file that a person has just sent is waiting for the converter: it goes before any file of a site. */
async function uploadWaiting(knowledge: CrawlKnowledge, dependencies: CrawlDependencies): Promise<boolean>
{
  const waiting = await knowledge.firstLoadDue(new Date(dependencies.now()), 100);
  return waiting.some((item) => item.kind === "FILE");
}

/**
 * Reads the files that the pages of a round linked, one at a time, each under Docling's lock and with the pause after a
 * conversion: Docling is shared with other products. A file is read as one the owner sent is: the same bytes as the one kept are
 * not converted again, and a file that cannot be read is a problem with its reason. Stops when the lock is taken by someone else, when a file
 * someone has just sent is waiting, or at the time limit, and says whether files are left for the next check. Whatever
 * happens to a file, it is read for this round: it is tried again at the next round.
 */
export async function readSiteFiles(
  knowledge: CrawlKnowledge,
  scope: KnowledgeScope,
  source: ClaimedSource,
  limits: SiteFileLimits,
  files: FileDependencies,
  dependencies: CrawlDependencies,
  failed: (error: unknown) => void,
): Promise<boolean>
{
  const convert = files.convert;
  for (;;)
  {
    // Once a round has read as many as it may, the files that are left are not read, and the problem says how many.
    const left = await knowledge.skipFiles(scope, source.id, limits.max);
    if (left > 0)
    {
      await knowledge.recordProblem(
        scope,
        source.id,
        filesProblemAddress(source),
        filesLeftOutReason(limits.max, left),
      );
    }
    const address = await knowledge.nextFile(scope, source.id);
    if (address === null) return false;
    if (dependencies.stopped() || dependencies.now() >= limits.stopAt) return true;
    if (await uploadWaiting(knowledge, dependencies)) return true;
    const lease = await files.lock.tryAcquire();
    if (lease === null) return true;
    try
    {
      await dependencies.pause(limits.pauseMs);
      const reading = { converted: false };
      const watched: FileDependencies = {
        ...files,
        convert: convert === null ? null : (file, signal, lastPage, contentType, firstPage) =>
        {
          reading.converted = true;
          return convert(file, signal, lastPage, contentType, firstPage);
        },
      };
      const outcome = await readFileSource(
        knowledge,
        scope,
        { ...source, address, uploadLink: null },
        limits.file,
        watched,
        { inSite: true },
      );
      // Read for this round, whatever came of it. A file that is gone is not seen, so that it stops answering when the round ends.
      await knowledge.markRead(scope, source.id, address, outcome.gone !== true, null);
      if (reading.converted) await dependencies.pause(limits.conversionPauseMs);
    }
    finally
    {
      await lease.release().catch((error: unknown) => failed(error));
    }
  }
}
