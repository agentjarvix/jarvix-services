import type {
  IOvertureScanProgress,
  OvertureScanProgress,
} from "../../src/application/pipelines/overture-scan-progress-contract.ts";

/** The scan progress of cities kept in memory, for tests of the scan that need no database. */
export class InMemoryScanProgress implements IOvertureScanProgress
{
  readonly rows = new Map<string, OvertureScanProgress>();
  readonly saves: OvertureScanProgress[] = [];

  read(regionId: string): Promise<OvertureScanProgress | null>
  {
    return Promise.resolve(this.rows.get(regionId) ?? null);
  }

  save(progress: OvertureScanProgress): Promise<void>
  {
    this.rows.set(progress.regionId, progress);
    this.saves.push(progress);
    return Promise.resolve();
  }

  clear(regionId: string): Promise<void>
  {
    this.rows.delete(regionId);
    return Promise.resolve();
  }
}
