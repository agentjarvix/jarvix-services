import type { KnowledgeScope } from "../../domain/repositories/i-knowledge-repository.ts";
import { type FileDependencies, type FileLimits, readFileSource } from "./file-reader.ts";
import { type CrawlDependencies, type CrawlKnowledge, type CrawlLimits, crawlSite } from "./site-crawler.ts";

/** How a pass takes and reads the sources that are due. */
export interface CheckPassSettings
{
  readonly limits: CrawlLimits;
  /** What the reading of a file is bounded by. */
  readonly fileLimits: FileLimits;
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
}

/** What a deployment may change about how sites are read; the rest follows from it. */
export interface CheckSettingsChoices
{
  readonly maxPages?: number;
  readonly deadlineSeconds?: number;
  readonly pauseMilliseconds?: number;
  readonly sourcesPerScope?: number;
  readonly retrySeconds?: number;
  readonly fileMaxPages?: number;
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
    },
    fileLimits: { maxPages: choices.fileMaxPages ?? 200 },
    sourcesPerScope: choices.sourcesPerScope ?? 3,
    filesPerScope: choices.filesPerScope ?? 1,
    filePauseMs: (choices.filePauseSeconds ?? 10) * 1000,
    leaseSeconds: deadlineSeconds * 2,
    retrySeconds: choices.retrySeconds ?? 3600,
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

/**
 * One pass: for each application and tenant with a site due at `now`, take some of its sites and read each, one after
 * the other. A site that cannot be read keeps answering with the version in force, and is tried again soon when its
 * start page failed. One site's failure is reported and never stops the others.
 */
export async function checkDueSources(
  knowledge: CrawlKnowledge,
  settings: CheckPassSettings,
  dependencies: CrawlDependencies,
  files: FileDependencies,
  failed: CheckFailure,
): Promise<CheckPassResult>
{
  const scopes = await knowledge.scopesDue(new Date(dependencies.now()));
  let sources = 0;
  let filesRead = 0;
  let pages = 0;
  let changed = 0;
  let removed = 0;
  let failures = 0;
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
      sources += 1;
      const retry = Math.min(source.checkIntervalSeconds, settings.retrySeconds);
      try
      {
        const outcome = await crawlSite(knowledge, scope, source, settings.limits, dependencies);
        pages += outcome.pages;
        changed += outcome.changed;
        if (outcome.complete && outcome.footerAddress !== null)
        {
          removed += await knowledge.removeUnseen(scope, source.id, outcome.seen, outcome.footerAddress);
        }
        await knowledge.finishCheck(scope, source.id, {
          at: new Date(dependencies.now()),
          error: outcome.error,
          dueInSeconds: outcome.startFailed ? retry : source.checkIntervalSeconds,
        });
      }
      catch (error)
      {
        failures += 1;
        failed(scope, source.id, error);
        await knowledge.finishCheck(scope, source.id, {
          at: new Date(dependencies.now()),
          error: "The check failed",
          dueInSeconds: retry,
        }).catch((finishError: unknown) => failed(scope, source.id, finishError));
      }
    }
    // Files after the sites, a few at a time and one at a time, and a pause after each: Docling is shared with other
    // products, and a tenant that gives many PDFs at once is read little by little.
    for (let taken = 0; taken < settings.filesPerScope && !dependencies.stopped(); taken += 1)
    {
      const [source] = await knowledge.claimDue(
        scope,
        new Date(dependencies.now()),
        1,
        settings.leaseSeconds,
        "FILE",
      );
      if (source === undefined) break;
      sources += 1;
      filesRead += 1;
      const retry = Math.min(source.checkIntervalSeconds, settings.retrySeconds);
      try
      {
        const outcome = await readFileSource(knowledge, scope, source, settings.fileLimits, files);
        changed += outcome.changed;
        await knowledge.finishCheck(scope, source.id, {
          at: new Date(dependencies.now()),
          error: outcome.error,
          dueInSeconds: outcome.retrySoon ? retry : source.checkIntervalSeconds,
        });
      }
      catch (error)
      {
        failures += 1;
        failed(scope, source.id, error);
        await knowledge.finishCheck(scope, source.id, {
          at: new Date(dependencies.now()),
          error: "The check failed",
          dueInSeconds: retry,
        }).catch((finishError: unknown) => failed(scope, source.id, finishError));
      }
      await dependencies.pause(settings.filePauseMs);
    }
  }
  return { scopes: scopes.length, sources, files: filesRead, pages, changed, removed, failed: failures };
}
