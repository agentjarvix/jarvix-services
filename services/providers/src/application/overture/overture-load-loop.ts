import type { Logger } from "pino";
import type { z } from "zod";
import { OvertureRegionalAdmissionSchema } from "../configurations/overture-configuration.ts";
import type { ScheduledPipelineKey } from "../configurations/pipeline-configuration.ts";
import { causeChain } from "../pipelines/failure-causes.ts";
import { type OvertureScanOutcome } from "./overture-region-scan.ts";
import { waitUnlessAborted } from "./overture-retry.ts";

type Admission = z.output<typeof OvertureRegionalAdmissionSchema>;

/** The result of asking for one city's lock: held by someone else, or the work was done with it. */
export interface RegionLockBusy
{
  readonly status: "busy";
}

export interface RegionLockExecuted<Result>
{
  readonly status: "executed";
  readonly value: Result;
}

export type RegionLockResult<Result> = RegionLockBusy | RegionLockExecuted<Result>;

export interface OvertureLoadLoopDependencies
{
  /** The cities that have no receipt for their present input, each with that input; never waits for a lock. */
  readonly due: (now: Date, signal: AbortSignal) => Promise<ReadonlyMap<string, ScheduledPipelineKey>>;
  /** Runs the operation holding the city's lock, or answers busy at once when another process holds it. */
  readonly withRegionLock: <Result>(
    regionId: string,
    operation: (signal: AbortSignal) => Promise<Result>,
  ) => Promise<RegionLockResult<Result>>;
  readonly scan: (admission: Admission, signal: AbortSignal) => Promise<OvertureScanOutcome>;
  readonly logger: Logger;
  readonly now: () => number;
  /** How long the loop waits between rounds. */
  readonly intervalMilliseconds: number;
}

/**
 * The load of the Places of the cities, as a loop: every round it looks for the cities that have no receipt for their
 * present input and starts the scan of each one that is not already being scanned by this process, without waiting for
 * it, so that a city asked for while others are scanning starts in the next round. A scan holds the city's lock, which
 * decides between processes; it never waits for it.
 */
export class OvertureLoadLoop
{
  private readonly running = new Map<string, Promise<void>>();

  constructor(private readonly dependencies: OvertureLoadLoopDependencies)
  {}

  /** One round: starts what is due and returns, with the scans going on. */
  async round(signal: AbortSignal): Promise<void>
  {
    const { due, now, logger } = this.dependencies;
    let work: ReadonlyMap<string, ScheduledPipelineKey>;
    try
    {
      work = await due(new Date(now()), signal);
    }
    catch (error)
    {
      signal.throwIfAborted();
      logger.error({ event: "overture_load_due_failed", causes: causeChain(error), err: error });
      return;
    }
    for (const key of work.values())
    {
      if (this.running.has(key.regionId)) continue;
      const admission = OvertureRegionalAdmissionSchema.parse(key.inputData);
      const scanning = this.scanRegion(admission, signal).finally(() => this.running.delete(key.regionId));
      this.running.set(key.regionId, scanning);
    }
  }

  /** Resolves when every scan this process has started has ended. */
  async idle(): Promise<void>
  {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }

  /** Rounds until the signal aborts, then waits for the scans to stop. */
  async run(signal: AbortSignal): Promise<void>
  {
    while (!signal.aborted)
    {
      await this.round(signal).catch((error: unknown) =>
      {
        if (!signal.aborted) throw error;
      });
      try
      {
        await waitUnlessAborted(this.dependencies.intervalMilliseconds, signal);
      }
      catch
      {
        break;
      }
    }
    await this.idle();
  }

  private async scanRegion(admission: Admission, signal: AbortSignal): Promise<void>
  {
    const { withRegionLock, scan, logger } = this.dependencies;
    try
    {
      const result = await withRegionLock(
        admission.regionId,
        (lockSignal) => scan(admission, AbortSignal.any([signal, lockSignal])),
      );
      if (result.status === "busy") return;
      logger.info({ event: "overture_scan_ended", regionId: admission.regionId, outcome: result.value });
    }
    catch (error)
    {
      if (signal.aborted) return;
      logger.error({
        event: "overture_scan_failed_unexpectedly",
        regionId: admission.regionId,
        causes: causeChain(error),
        err: error,
      });
    }
  }
}
