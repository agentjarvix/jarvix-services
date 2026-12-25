import { type PostgreSqlOwnershipResult, withPostgreSqlOwnership } from "@agentjarvix/sdk/ownership";
import type pg from "pg";
import { PipelineConfigurationSchema } from "../../application/configurations/pipeline-configuration.ts";
export type {
  PostgreSqlOwnershipBusy as PipelineBusy,
  PostgreSqlOwnershipExecuted as PipelineExecuted,
  PostgreSqlOwnershipResult as PipelineOwnershipResult,
} from "@agentjarvix/sdk/ownership";

/** Guard every native entry/recovery on a dedicated regional ownership pool. */
export async function withPipelineOwnership<Result>(
  pool: pg.Pool,
  regionId: string,
  pipelineName: string,
  execute: (signal: AbortSignal) => Promise<Result>,
): Promise<PostgreSqlOwnershipResult<Result>>
{
  const region = PipelineConfigurationSchema.shape.regionId.parse(regionId).toLowerCase();
  const pipeline = PipelineConfigurationSchema.shape.pipelineName.parse(pipelineName);
  return withPostgreSqlOwnership(pool, ["jarvix-pipeline", region, pipeline], execute);
}
