import type { Logger } from "pino";
import type { z } from "zod";
import {
  overturePipelineName,
  overtureProducerVersion,
  type OvertureRegionalAdmissionSchema,
} from "../configurations/overture-configuration.ts";
import type { PipelineStore } from "../configurations/pipeline-configuration.ts";
import { causeChain } from "../pipelines/failure-causes.ts";
import {
  emptyOvertureScanCounts,
  type IOvertureScanProgress,
  type OvertureScanCounts,
  type OvertureScanProgress,
} from "../pipelines/overture-scan-progress-contract.ts";
import { PipelineCompletion } from "../pipelines/pipeline-completion-contract.ts";
import type { ProcessOvertureBatch } from "./overture-batch.ts";
import {
  overtureBackoffMilliseconds,
  overtureFailure,
  recoveryWindowMilliseconds,
  waitUnlessAborted,
} from "./overture-retry.ts";

type Admission = z.output<typeof OvertureRegionalAdmissionSchema>;

/** What a scan of one city did in the time it was given. */
export type OvertureScanOutcome =
  /** The city's receipt was recorded: nothing is left to load for its present input. */
  | "COMPLETED"
  /** The receipt was already there. */
  | "SETTLED"
  /** The city's load was paused: the scan stopped at a confirmed batch and resumes where it stopped. */
  | "PAUSED"
  /** A batch failed: the scan waits for its next attempt, and the cursor is kept. */
  | "WAITING"
  /** The scan failed past its window, or failed for good: it stays as it is until the city's input changes. */
  | "GAVE_UP";

export interface OvertureScanDependencies
{
  readonly progress: IOvertureScanProgress;
  readonly processBatch: ProcessOvertureBatch;
  readonly repository: Pick<PipelineStore<unknown, unknown>, "readCompletion" | "recordCompletion">;
  readonly logger: Logger;
  readonly now: () => number;
}

function advance(
  previous: OvertureScanCounts,
  confirmed: Awaited<ReturnType<ProcessOvertureBatch>>,
): OvertureScanCounts
{
  return {
    scanned: previous.scanned + confirmed.scanned,
    skipped: previous.skipped + confirmed.skipped,
    submitted: previous.submitted + confirmed.submitted,
    refused: previous.refused + confirmed.refusals.length,
    noUsablePhone: previous.noUsablePhone
      + confirmed.refusals.filter((refusal) => refusal.reason === "NO_USABLE_PHONE").length,
    phoneIdentityConflict: previous.phoneIdentityConflict
      + confirmed.refusals.filter((refusal) => refusal.reason === "PHONE_IDENTITY_CONFLICT").length,
    lastSubmitted: confirmed.submitted,
  };
}

/**
 * Scans one city's frozen input from where it stopped, batch by batch, keeping the cursor after every confirmed batch,
 * and records the receipt when the last batch is confirmed. The caller holds the city's lock. A batch that fails
 * leaves the cursor where it was and waits for its next attempt with a growing delay; it is tried until the failures
 * have gone on for the recovery window, and then the scan gives up until the input changes. A different input restarts
 * the cursor.
 */
export async function scanOvertureRegion(
  dependencies: OvertureScanDependencies,
  admission: Admission,
  signal: AbortSignal,
): Promise<OvertureScanOutcome>
{
  const { progress, processBatch, repository, logger, now } = dependencies;
  signal.throwIfAborted();
  if (
    await repository.readCompletion(admission.regionId, admission.fingerprint, overtureProducerVersion)
    !== null
  )
  {
    await progress.clear(admission.regionId);
    return "SETTLED";
  }
  const kept = await progress.read(admission.regionId);
  let state: OvertureScanProgress = kept !== null && kept.inputFingerprint === admission.fingerprint
    ? kept
    : {
      regionId: admission.regionId,
      inputFingerprint: admission.fingerprint,
      cursor: { asset: 0, row: 0 },
      counts: emptyOvertureScanCounts,
      startedAt: new Date(now()).toISOString(),
      attempts: 0,
      windowStartedAt: null,
      nextAttemptAt: null,
      givenUp: false,
    };
  if (state.givenUp) return "GAVE_UP";
  if (state.nextAttemptAt !== null && Date.parse(state.nextAttemptAt) > now()) return "WAITING";
  const operationId = `${admission.regionId}:${admission.fingerprint}`;
  // A scan restarted at the same fingerprint keeps its cursor, so a restart that has nothing kept begins at the start.
  if (kept === null || kept.inputFingerprint !== admission.fingerprint) await progress.save(state);
  for (let cursor = state.cursor;;)
  {
    signal.throwIfAborted();
    // The gap follows a batch that wrote, and it comes before the next batch so the cursor is already kept.
    if (state.counts.lastSubmitted > 0)
    {
      await waitUnlessAborted(admission.loadProfile?.writeBatchGapMs ?? 0, signal);
    }
    let confirmed: Awaited<ReturnType<ProcessOvertureBatch>>;
    try
    {
      confirmed = await processBatch({ operationId, admission, cursor }, signal);
    }
    catch (error)
    {
      signal.throwIfAborted();
      const failure = overtureFailure(error);
      if (failure?.failureCode === "OVERTURE_CONTROL_PAUSED") return "PAUSED";
      const at = now();
      const windowStart = state.windowStartedAt === null ? at : Date.parse(state.windowStartedAt);
      const remaining = windowStart + recoveryWindowMilliseconds - at;
      const forGood = failure !== null && !failure.error.retryable;
      const expired = remaining <= 0;
      logger.warn({
        event: expired || forGood ? "overture_scan_given_up" : "overture_scan_failed",
        attempt: state.attempts,
        failureCode: failure?.failureCode,
        regionId: admission.regionId,
        causes: causeChain(failure?.error ?? error),
        err: failure?.error ?? error,
      });
      const waitMilliseconds = expired || forGood
        ? 0
        : overtureBackoffMilliseconds(
          failure?.failureCode ?? "OVERTURE_UNEXPECTED_FAILURE",
          state.attempts,
          remaining,
        );
      state = {
        ...state,
        attempts: state.attempts + 1,
        windowStartedAt: new Date(windowStart).toISOString(),
        nextAttemptAt: expired || forGood ? null : new Date(at + waitMilliseconds).toISOString(),
        givenUp: expired || forGood,
      };
      await progress.save(state);
      return state.givenUp ? "GAVE_UP" : "WAITING";
    }
    signal.throwIfAborted();
    state = {
      ...state,
      cursor: confirmed.nextCursor ?? state.cursor,
      counts: advance(state.counts, confirmed),
      attempts: 0,
      windowStartedAt: null,
      nextAttemptAt: null,
    };
    // The cursor is kept after every confirmed batch, so a stop resumes at the next one.
    if (confirmed.nextCursor === null) break;
    cursor = confirmed.nextCursor;
    await progress.save(state);
  }
  const { counts } = state;
  await repository.recordCompletion(
    new PipelineCompletion({
      regionId: admission.regionId,
      pipelineName: overturePipelineName,
      inputFingerprint: admission.fingerprint,
      producerVersion: overtureProducerVersion,
      completedAt: new Date(now()).toISOString(),
      recordCount: String(counts.submitted - counts.refused),
      overtureSummary: {
        startedAt: state.startedAt,
        durationMs: Math.max(0, now() - Date.parse(state.startedAt)),
        release: admission.publication.release,
        refusalCounts: [
          ...(counts.noUsablePhone > 0
            ? [{ reason: "NO_USABLE_PHONE" as const, count: counts.noUsablePhone }]
            : []),
          ...(counts.phoneIdentityConflict > 0
            ? [{ reason: "PHONE_IDENTITY_CONFLICT" as const, count: counts.phoneIdentityConflict }]
            : []),
        ],
      },
    }),
  );
  await progress.clear(admission.regionId);
  return "COMPLETED";
}
