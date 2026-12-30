import { z } from "zod";
import { OvertureCursorSchema } from "../overture/overture-source-contract.ts";

/** What a scan has counted so far, for the receipt it records when it ends; never rows or the city's publication. */
export const OvertureScanCountsSchema = z.strictObject({
  scanned: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  submitted: z.int().nonnegative(),
  refused: z.int().nonnegative(),
  noUsablePhone: z.int().nonnegative(),
  phoneIdentityConflict: z.int().nonnegative(),
  lastSubmitted: z.int().nonnegative(),
});

export type OvertureScanCounts = z.output<typeof OvertureScanCountsSchema>;

export const emptyOvertureScanCounts: OvertureScanCounts = {
  scanned: 0,
  skipped: 0,
  submitted: 0,
  refused: 0,
  noUsablePhone: 0,
  phoneIdentityConflict: 0,
  lastSubmitted: 0,
};

export const OvertureScanCursorSchema = OvertureCursorSchema;

/**
 * Where the load of one city stopped: the input the scan reads, the cursor of the next batch, the counts, and, after a
 * batch failed, how many times in a row and until when the scan waits. A scan that gave up is left for a changed input.
 */
export interface OvertureScanProgress
{
  readonly regionId: string;
  readonly inputFingerprint: string;
  readonly cursor: z.output<typeof OvertureCursorSchema>;
  readonly counts: OvertureScanCounts;
  readonly startedAt: string;
  readonly attempts: number;
  /** When the first failure of the present run of failures happened; null while the scan is not failing. */
  readonly windowStartedAt: string | null;
  readonly nextAttemptAt: string | null;
  readonly givenUp: boolean;
}

/** The one thing kept between the batches of a city's scan. */
export interface IOvertureScanProgress
{
  read(regionId: string): Promise<OvertureScanProgress | null>;
  /** Keeps the progress of the city, replacing what was kept for it, whatever input it was for. */
  save(progress: OvertureScanProgress): Promise<void>;
  /** Forgets the city's progress; a no-op when there is none. */
  clear(regionId: string): Promise<void>;
}
