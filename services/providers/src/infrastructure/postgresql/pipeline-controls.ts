import type { Kysely } from "kysely";
import type {
  IPipelineControls,
  PipelineControlKey,
  PipelineRegion,
} from "../../application/configurations/pipeline-configuration.ts";
import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import type { DB } from "./generated/database.ts";

export class PostgreSqlPipelineControls implements IPipelineControls
{
  constructor(
    private readonly database: Kysely<DB>,
    private readonly pipelineName: string,
    private readonly cities: Pick<ICities, "readRegions">,
  )
  {}

  async enabled(): Promise<readonly PipelineControlKey[]>
  {
    const rows = await this.database.selectFrom("ingestion.pipelineState")
      .select("regionId").where("pipelineName", "=", this.pipelineName).where("mode", "=", "LIVE")
      .where("state", "=", "ENABLED").orderBy("regionId").execute();
    return rows.map((row): PipelineControlKey => ({ regionId: row.regionId, mode: "LIVE" }));
  }

  async regions(regionIds: readonly string[]): Promise<readonly PipelineRegion[]>
  {
    return regionIds.length === 0 ? [] : await this.cities.readRegions(regionIds);
  }
}
