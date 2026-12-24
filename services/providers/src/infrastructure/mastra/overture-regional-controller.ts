import type { AnyWorkflow } from "@mastra/core/workflows";
import type pg from "pg";
import type { z } from "zod";
import {
  overturePipelineName,
  OvertureRegionalAdmissionSchema,
} from "../../application/configurations/overture-configuration.ts";
import { RegionalPipeline, regionalPipelineRunId } from "./regional-pipeline.ts";

/** Regional ownership wraps every supported native entry. */
export class OvertureRegionalController
{
  constructor(private readonly workflow: AnyWorkflow, private readonly pool: pg.Pool)
  {}

  start(requestId: string, input: z.output<typeof OvertureRegionalAdmissionSchema>)
  {
    const pinned = OvertureRegionalAdmissionSchema.parse(input);
    return new RegionalPipeline(this.workflow, this.pool, pinned.regionId, overturePipelineName)
      .start(requestId, { inputData: pinned });
  }

  async recover(requestId: string, regionId: string)
  {
    const runId = regionalPipelineRunId(overturePipelineName, regionId, requestId);
    const previous = await this.workflow.getWorkflowRunById(runId);
    if (previous === null) throw new Error("Overture recovery requires its existing native run");
    if (previous.status === "failed" || previous.status === "canceled")
    {
      throw new Error("Overture recovery of a failed or canceled run is not yet supported");
    }
    const pipeline = new RegionalPipeline(this.workflow, this.pool, regionId, overturePipelineName);
    if (previous.status === "pending")
    {
      return pipeline.start(requestId, {
        inputData: OvertureRegionalAdmissionSchema.parse(previous.payload),
      });
    }
    return pipeline.restart(requestId);
  }
}
