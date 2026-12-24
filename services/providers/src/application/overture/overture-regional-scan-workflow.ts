import { createStep, createWorkflow } from "@mastra/core/workflows";
import type { Logger } from "pino";
import { z } from "zod";
import {
  type ConfirmedOvertureBatch,
  OvertureBatchInputSchema,
  type ProcessOvertureBatch,
} from "./overture-batch.ts";
import { retryOvertureOperation, waitUnlessAborted } from "./overture-retry.ts";
import { OvertureCursorSchema } from "./overture-source-contract.ts";

/** `startedAt` is optional so a scan retained before the duration was measured still resumes. */
const ScanInputSchema = OvertureBatchInputSchema.omit({ cursor: true }).extend({
  startedAt: z.iso.datetime({ offset: true }).optional(),
});

/** What a scan carries from one batch to the next: the cursor and counts, never rows or the city's publication. */
const OvertureScanCountsSchema = z.strictObject({
  cursor: OvertureCursorSchema.nullable(),
  scanned: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  submitted: z.int().nonnegative(),
  refused: z.int().nonnegative(),
  noUsablePhone: z.int().nonnegative(),
  phoneIdentityConflict: z.int().nonnegative(),
  lastSubmitted: z.int().nonnegative(),
});

export const OvertureScanProgressSchema = ScanInputSchema.extend(OvertureScanCountsSchema.shape);

type OvertureScanCounts = z.output<typeof OvertureScanCountsSchema>;

function advance(previous: OvertureScanCounts, confirmed: ConfirmedOvertureBatch): OvertureScanCounts
{
  return {
    cursor: confirmed.nextCursor,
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
 * Scan one frozen regional publication; the caller owns reconciliation and completion. Each batch is one step that
 * persists only the cursor and the counts, and the city's publication is read from the scan's own input. A batch
 * that fails retryably is retried inside its step; a restart resumes at the last batch whose step finished.
 */
export function createOvertureRegionalScanWorkflow(processBatch: ProcessOvertureBatch, logger: Logger)
{
  const scanNextBatch = createStep({
    id: "scan-next-overture-batch",
    inputSchema: OvertureScanCountsSchema,
    outputSchema: OvertureScanCountsSchema,
    execute: async (step) =>
    {
      const { abortSignal, runId } = step;
      abortSignal.throwIfAborted();
      const previous = OvertureScanCountsSchema.parse(step.inputData);
      const scan = ScanInputSchema.parse(step.getInitData());
      const cursor = previous.cursor;
      if (cursor === null) throw new Error("A finished Overture scan has no next batch");
      // The gap follows a batch that wrote, and it comes before the next batch so the cursor is already persisted.
      if (previous.lastSubmitted > 0)
      {
        await waitUnlessAborted(scan.admission.loadProfile?.writeBatchGapMs ?? 0, abortSignal);
      }
      const confirmed = await retryOvertureOperation(
        () => processBatch({ operationId: scan.operationId, admission: scan.admission, cursor }, abortSignal),
        { stage: "overture-process-batch", runId, input: scan, logger },
        abortSignal,
      );
      abortSignal.throwIfAborted();
      return OvertureScanCountsSchema.parse(advance(previous, confirmed));
    },
  });
  const result = createStep({
    id: "overture-scan-result",
    inputSchema: OvertureScanCountsSchema,
    outputSchema: OvertureScanProgressSchema,
    execute: (step) =>
      Promise.resolve(
        OvertureScanProgressSchema.parse({ ...ScanInputSchema.parse(step.getInitData()), ...step.inputData }),
      ),
  });
  return createWorkflow({
    id: "overture-regional-scan",
    inputSchema: ScanInputSchema,
    outputSchema: OvertureScanProgressSchema,
    retryConfig: { attempts: 0, delay: 0 },
  }).map(() =>
    Promise.resolve(OvertureScanCountsSchema.parse({
      cursor: { asset: 0, row: 0 },
      scanned: 0,
      skipped: 0,
      submitted: 0,
      refused: 0,
      noUsablePhone: 0,
      phoneIdentityConflict: 0,
      lastSubmitted: 0,
    })), { id: "start-overture-regional-scan" })
    .dountil(
      Object.assign(scanNextBatch, {
        description: "Advance only after each bounded group is confirmed",
        metadata: { pipeline: "overture-import" },
      }),
      ({ inputData }) => Promise.resolve(OvertureScanCountsSchema.parse(inputData).cursor === null),
    )
    .then(result)
    .commit();
}
