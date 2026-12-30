import type { Kysely, Selectable } from "kysely";
import {
  type IOvertureScanProgress,
  OvertureScanCountsSchema,
  OvertureScanCursorSchema,
  type OvertureScanProgress,
} from "../../application/pipelines/overture-scan-progress-contract.ts";
import type { DB, OvertureScanProgress as OvertureScanProgressTable } from "./generated/database.ts";

function progressFromRow(row: Selectable<OvertureScanProgressTable>): OvertureScanProgress
{
  return {
    regionId: row.regionId,
    inputFingerprint: row.inputFingerprint,
    cursor: OvertureScanCursorSchema.parse(row.cursor),
    counts: OvertureScanCountsSchema.parse(row.counts),
    startedAt: row.startedAt.toISOString(),
    attempts: row.attempts,
    windowStartedAt: row.windowStartedAt === null ? null : row.windowStartedAt.toISOString(),
    nextAttemptAt: row.nextAttemptAt === null ? null : row.nextAttemptAt.toISOString(),
    givenUp: row.givenUp,
  };
}

/** Where each city's scan stopped, one row per city. */
export class PostgreSqlOvertureScanProgress implements IOvertureScanProgress
{
  constructor(private readonly database: Kysely<DB>)
  {}

  async read(regionId: string): Promise<OvertureScanProgress | null>
  {
    const row = await this.database.selectFrom("overtureScanProgress").selectAll()
      .where("regionId", "=", regionId).executeTakeFirst();
    return row === undefined ? null : progressFromRow(row);
  }

  async save(progress: OvertureScanProgress): Promise<void>
  {
    const values = {
      regionId: progress.regionId,
      inputFingerprint: progress.inputFingerprint,
      cursor: JSON.stringify(progress.cursor),
      counts: JSON.stringify(progress.counts),
      startedAt: progress.startedAt,
      attempts: progress.attempts,
      windowStartedAt: progress.windowStartedAt,
      nextAttemptAt: progress.nextAttemptAt,
      givenUp: progress.givenUp,
    };
    const { regionId: _regionId, ...changes } = values;
    await this.database.insertInto("overtureScanProgress").values(values)
      .onConflict((conflict) => conflict.column("regionId").doUpdateSet(changes)).execute();
  }

  async clear(regionId: string): Promise<void>
  {
    await this.database.deleteFrom("overtureScanProgress").where("regionId", "=", regionId).execute();
  }
}
