import type { KnowledgeScope } from "../../domain/repositories/i-knowledge-repository.ts";
import type { ClaimedSource } from "../../domain/repositories/i-knowledge-schedule.ts";
import { type FileDependencies, type FileLimits, type FileOutcome, readFileSource } from "./file-reader.ts";
import { readKeptPage } from "./kept-page.ts";
import { type CrawlDependencies, type CrawlKnowledge, type CrawlLimits, crawlSite } from "./site-crawler.ts";
import { filesProblemAddress, readSiteFiles } from "./site-files.ts";

/** How a pass takes and reads the sources that are due. */
export interface CheckPassSettings
{
  readonly limits: Omit<CrawlLimits, "linkFiles">;
  /** What the reading of a file is bounded by. */
  readonly fileLimits: FileLimits;
  /** The most files that a round of a site reads: the PDF, Word and Excel files that its pages link to. */
  readonly siteFilesMax: number;
  /** The most sites one pass takes for one tenant. */
  readonly sourcesPerScope: number;
  /** The most files one pass takes for one tenant: a first load of many PDFs goes little by little. */
  readonly filesPerScope: number;
  /** The wait after a file has been converted, so that Docling, which other products share, is not kept busy. */
  readonly filePauseMs: number;
  /** How long a taken source is kept from other passes: longer than the longest check, which stops at its deadline. */
  readonly leaseSeconds: number;
  /** When a source whose start page failed is tried again, at the soonest. */
  readonly retrySeconds: number;
  /** When a site that was read as far as one check goes is read again, to go on from there. */
  readonly resumeSeconds: number;
}

/** What a deployment may change about how sites are read; the rest follows from it. */
export interface CheckSettingsChoices
{
  readonly maxPages?: number;
  readonly deadlineSeconds?: number;
  readonly pauseMilliseconds?: number;
  readonly sourcesPerScope?: number;
  readonly retrySeconds?: number;
  readonly resumeSeconds?: number;
  readonly roundMax?: number;
  readonly groupIdlePages?: number;
  readonly newTextCharacters?: number;
  readonly fileMaxPages?: number;
  readonly siteFilesMax?: number;
  readonly filesPerScope?: number;
  readonly filePauseSeconds?: number;
}

/**
 * The settings of a pass: 200 pages, 15 minutes, half a second between requests, and a lease of twice the deadline, so
 * that a check that stops at its deadline and writes its last pages is never taken again by another pass.
 */
export function checkSettings(choices: CheckSettingsChoices = {}): CheckPassSettings
{
  const deadlineSeconds = choices.deadlineSeconds ?? 900;
  return {
    limits: {
      maxPages: choices.maxPages ?? 200,
      deadlineMs: deadlineSeconds * 1000,
      pauseMs: choices.pauseMilliseconds ?? 500,
      roundMax: choices.roundMax ?? 5000,
      groupIdlePages: choices.groupIdlePages ?? 50,
      newTextCharacters: choices.newTextCharacters ?? 200,
    },
    fileLimits: { maxPages: choices.fileMaxPages ?? 200 },
    siteFilesMax: choices.siteFilesMax ?? 300,
    sourcesPerScope: choices.sourcesPerScope ?? 3,
    filesPerScope: choices.filesPerScope ?? 1,
    filePauseMs: (choices.filePauseSeconds ?? 10) * 1000,
    leaseSeconds: deadlineSeconds * 2,
    retrySeconds: choices.retrySeconds ?? 3600,
    resumeSeconds: choices.resumeSeconds ?? 300,
  };
}

/** What one pass did, for its log. */
export interface CheckPassResult
{
  readonly scopes: number;
  readonly sources: number;
  /** How many of the sources were files. */
  readonly files: number;
  readonly pages: number;
  readonly changed: number;
  readonly removed: number;
  readonly failed: number;
}

/** What a pass tells about what went wrong with a source, never about what it read. */
export type CheckFailure = (scope: KnowledgeScope, sourceId: string, error: unknown) => void;

/** For how long what somebody asked to keep is tried again, when it was not its own fault: as long as the link of a file lasts. */
const keptRetryMs = 86_400_000;

/** How many never-read sources the first-load lane asks for at a time. */
const firstLoadBatch = 50;

interface PassCounters
{
  sources: number;
  files: number;
  pages: number;
  changed: number;
  removed: number;
  failed: number;
}

/**
 * One pass. First the first-load lane: the sources never read, across tenants, interleaved by tenant, one after the
 * other, with no limit per tenant, so that a new customer's files are read in one pass and not three. A file goes only
 * when Docling's lock is free; otherwise it stays for the next pass and the lane goes on with sites. Then, for each
 * platform and tenant with a source due at `now`, take some of its sites and read each, one after the other. A site
 * that cannot be read keeps answering with the version in force, and is tried again soon when its start page failed.
 * One source's failure is reported and never stops the others.
 */
export async function checkDueSources(
  knowledge: CrawlKnowledge,
  settings: CheckPassSettings,
  dependencies: CrawlDependencies,
  files: FileDependencies,
  failed: CheckFailure,
): Promise<CheckPassResult>
{
  const counters: PassCounters = { sources: 0, files: 0, pages: 0, changed: 0, removed: 0, failed: 0 };
  // The files that a site links to are read only where Docling is set up and a round may read some.
  const crawlLimits: CrawlLimits = {
    ...settings.limits,
    linkFiles: files.convert !== null && settings.siteFilesMax > 0,
  };

  /** When a source that failed for a moment is tried again; null for one that somebody kept and was tried for long enough. */
  const retryOf = ({ checkIntervalSeconds, keptAt }: ClaimedSource): number | null =>
    keptAt !== null && dependencies.now() - keptAt.getTime() > keptRetryMs
      ? null
      : Math.min(checkIntervalSeconds, settings.retrySeconds);

  /** Ends the check of a source that is read once: kept or in error, never again, unless it may yet be read. */
  const finishOnce = (scope: KnowledgeScope, source: ClaimedSource, outcome: FileOutcome): Promise<void> =>
  {
    const dueInSeconds = outcome.retrySoon ? retryOf(source) : null;
    return knowledge.finishCheck(scope, source.id, {
      heldUntil: source.heldUntil,
      at: new Date(dependencies.now()),
      error: outcome.error,
      dueInSeconds,
      ...(dueInSeconds === null ? { clearUploadLink: true } : {}),
    });
  };

  const readSite = async (scope: KnowledgeScope, source: ClaimedSource): Promise<void> =>
  {
    counters.sources += 1;
    const retry = retryOf(source);
    try
    {
      if (source.keptAt !== null)
      {
        const outcome = await readKeptPage(knowledge, scope, source, dependencies);
        counters.pages += 1;
        counters.changed += outcome.changed;
        await finishOnce(scope, source, outcome);
        return;
      }
      const started = dependencies.now();
      const outcome = await crawlSite(knowledge, scope, source, crawlLimits, dependencies);
      counters.pages += outcome.pages;
      counters.changed += outcome.changed;
      // The files of the round are read after its pages, and the round is over only when both were: a first load of many
      // files takes many checks, and the pages that were not seen stop answering only at its end.
      let filesLeft = false;
      if (crawlLimits.linkFiles && outcome.complete)
      {
        // What was said of the files left out of the last round is over; a round that leaves some out says it again.
        if (outcome.newRound) await knowledge.resolveProblem(scope, source.id, filesProblemAddress(source));
        filesLeft = await readSiteFiles(
          knowledge,
          scope,
          source,
          {
            max: settings.siteFilesMax,
            file: settings.fileLimits,
            pauseMs: settings.limits.pauseMs,
            conversionPauseMs: settings.filePauseMs,
            stopAt: started + settings.limits.deadlineMs,
          },
          files,
          dependencies,
          (error) => failed(scope, "docling-lock", error),
        );
      }
      const over = outcome.complete && !filesLeft;
      if (over && outcome.footerAddress !== null)
      {
        counters.removed += await knowledge.removeUnseen(
          scope,
          source.id,
          await knowledge.seenInRound(scope, source.id),
          outcome.footerAddress,
        );
      }
      // The round is over only when every address was read: its addresses are deleted and the next round starts from the start page.
      if (over) await knowledge.endRound(scope, source.id);
      await knowledge.finishCheck(scope, source.id, {
        heldUntil: source.heldUntil,
        at: new Date(dependencies.now()),
        error: outcome.error,
        dueInSeconds: outcome.startFailed
          ? retry
          : outcome.resume || filesLeft
          ? settings.resumeSeconds
          : source.checkIntervalSeconds,
      });
    }
    catch (error)
    {
      counters.failed += 1;
      failed(scope, source.id, error);
      await knowledge.finishCheck(scope, source.id, {
        heldUntil: source.heldUntil,
        at: new Date(dependencies.now()),
        error: "The check failed",
        dueInSeconds: retry,
      }).catch((finishError: unknown) => failed(scope, source.id, finishError));
    }
  };

  const readFile = async (scope: KnowledgeScope, source: ClaimedSource): Promise<void> =>
  {
    counters.sources += 1;
    counters.files += 1;
    const retry = retryOf(source);
    try
    {
      const outcome = await readFileSource(knowledge, scope, source, settings.fileLimits, files);
      counters.changed += outcome.changed;
      // A file the person sent is read once.
      if (source.uploadLink !== null || source.keptAt !== null)
      {
        await finishOnce(scope, source, outcome);
        return;
      }
      await knowledge.finishCheck(scope, source.id, {
        heldUntil: source.heldUntil,
        at: new Date(dependencies.now()),
        error: outcome.error,
        dueInSeconds: outcome.retrySoon ? retry : source.checkIntervalSeconds,
      });
    }
    catch (error)
    {
      counters.failed += 1;
      failed(scope, source.id, error);
      await knowledge.finishCheck(scope, source.id, {
        heldUntil: source.heldUntil,
        at: new Date(dependencies.now()),
        error: "The check failed",
        dueInSeconds: retry,
      }).catch((finishError: unknown) => failed(scope, source.id, finishError));
    }
  };

  /**
   * Takes a file under Docling's lock and reads it, then pauses with the lock still held: Docling is shared with other
   * products, so across every process it sees one conversion and then the pause. False when the lock is taken or there
   * is no file to take: the files wait for the next pass.
   */
  const withLock = async (
    take: () => Promise<ClaimedSource | null>,
    scope: KnowledgeScope,
  ): Promise<boolean> =>
  {
    const lease = await files.lock.tryAcquire();
    if (lease === null) return false;
    try
    {
      const source = await take();
      if (source === null) return false;
      await readFile(scope, source);
      await dependencies.pause(settings.filePauseMs);
      return true;
    }
    finally
    {
      await lease.release().catch((error: unknown) => failed(scope, "docling-lock", error));
    }
  };

  // The first-load lane.
  const skipped = new Set<string>();
  while (!dependencies.stopped())
  {
    const due = await knowledge.firstLoadDue(new Date(dependencies.now()), firstLoadBatch + skipped.size);
    let progressed = false;
    for (const item of due)
    {
      if (dependencies.stopped()) break;
      if (skipped.has(item.sourceId)) continue;
      const claim = async (): Promise<ClaimedSource | null> =>
        knowledge.claimFirstLoad(
          item.scope,
          item.sourceId,
          new Date(dependencies.now()),
          settings.leaseSeconds,
        );
      if (item.kind === "FILE")
      {
        if (await withLock(claim, item.scope)) progressed = true;
        else skipped.add(item.sourceId);
        continue;
      }
      const source = await claim();
      if (source === null) continue;
      await readSite(item.scope, source);
      progressed = true;
    }
    if (!progressed) break;
  }

  const scopes = await knowledge.scopesDue(new Date(dependencies.now()));
  for (const scope of scopes)
  {
    // One source at a time, so that the lease of each starts when its reading starts: sources taken together and read
    // one after the other would let the lease of the last run out while it is still being read.
    for (let taken = 0; taken < settings.sourcesPerScope && !dependencies.stopped(); taken += 1)
    {
      const [source] = await knowledge.claimDue(
        scope,
        new Date(dependencies.now()),
        1,
        settings.leaseSeconds,
      );
      if (source === undefined) break;
      await readSite(scope, source);
    }
    // Files after the sites, a few at a time and one at a time, and a pause after each: Docling is shared with other
    // products, and a tenant that gives many PDFs at once is read little by little.
    for (let taken = 0; taken < settings.filesPerScope && !dependencies.stopped(); taken += 1)
    {
      const took = await withLock(async () =>
      {
        const [source] = await knowledge.claimDue(
          scope,
          new Date(dependencies.now()),
          1,
          settings.leaseSeconds,
          "FILE",
        );
        return source ?? null;
      }, scope);
      if (!took) break;
    }
  }
  return { scopes: scopes.length, ...counters };
}
