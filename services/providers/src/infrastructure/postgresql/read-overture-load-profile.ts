import type pg from "pg";
import {
  type OvertureLoadProfile,
  OvertureLoadProfileSchema,
} from "../../domain/repositories/provider/overture-load-profile.ts";

export async function readOvertureLoadProfile(database: Pick<pg.Pool, "query">): Promise<OvertureLoadProfile>
{
  const result = await database.query<OvertureLoadProfile>(
    `SELECT catalog_url AS "catalogUrl",
            interval_seconds AS "intervalSeconds",
            scan_batch_size AS "scanBatchSize",
            write_batch_size AS "writeBatchSize",
            write_batch_gap_ms AS "writeBatchGapMs"
     FROM ingestion.overture_load_profile
     WHERE singleton`,
  );
  const profile = result.rows[0];
  if (profile === undefined) throw new Error("Overture load profile is missing");
  return OvertureLoadProfileSchema.parse(profile);
}
