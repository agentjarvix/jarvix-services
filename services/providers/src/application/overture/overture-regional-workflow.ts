import { createStep, createWorkflow } from "@mastra/core/workflows";
import {
  overturePipelineName,
  overtureProducerVersion,
  OvertureRegionalAdmissionSchema,
} from "../configurations/overture-configuration.ts";
import type { PipelineStore } from "../configurations/pipeline-configuration.ts";
import { PipelineCompletion } from "../pipelines/pipeline-completion-contract.ts";
import type { createOvertureRegionalAdmissionWorkflow } from "./overture-regional-admission-workflow.ts";
import {
  type createOvertureRegionalScanWorkflow,
  OvertureScanProgressSchema,
} from "./overture-regional-scan-workflow.ts";

/** Scan a frozen city input and record completion only after all batches are confirmed. */
export function createOvertureRegionalWorkflow(
  admission: ReturnType<typeof createOvertureRegionalAdmissionWorkflow>,
  scan: ReturnType<typeof createOvertureRegionalScanWorkflow>,
  repository: Pick<PipelineStore<unknown, unknown>, "recordCompletion">,
)
{
  const complete = createStep({
    id: "record-overture-completion",
    inputSchema: OvertureScanProgressSchema,
    outputSchema: PipelineCompletion.schema,
    execute: async ({ inputData, abortSignal }) =>
    {
      abortSignal.throwIfAborted();
      if (inputData.cursor !== null) throw new Error("Incomplete Overture scan cannot record completion");
      const receipt = await repository.recordCompletion(
        new PipelineCompletion({
          regionId: inputData.admission.regionId,
          pipelineName: overturePipelineName,
          inputFingerprint: inputData.admission.fingerprint,
          producerVersion: overtureProducerVersion,
          completedAt: new Date().toISOString(),
          recordCount: String(inputData.submitted - inputData.refused),
          overtureSummary: {
            ...(inputData.startedAt === undefined ? {} : {
              startedAt: inputData.startedAt,
              durationMs: Math.max(0, Date.now() - Date.parse(inputData.startedAt)),
            }),
            release: inputData.admission.publication.release,
            refusalCounts: [
              ...(inputData.noUsablePhone > 0
                ? [{ reason: "NO_USABLE_PHONE" as const, count: inputData.noUsablePhone }]
                : []),
              ...(inputData.phoneIdentityConflict > 0
                ? [{ reason: "PHONE_IDENTITY_CONFLICT" as const, count: inputData.phoneIdentityConflict }]
                : []),
            ],
          },
        }),
      );
      abortSignal.throwIfAborted();
      return PipelineCompletion.schema.parse(receipt);
    },
  });
  return createWorkflow({
    id: "overture-regional-acquisition",
    inputSchema: OvertureRegionalAdmissionSchema,
    outputSchema: PipelineCompletion.schema,
    retryConfig: { attempts: 0, delay: 0 },
  }).then(Object.assign(admission, {
    description: "Pin the city boundary and Places publication",
    metadata: { pipeline: "overture-import" },
  })).map(({ inputData, runId }) =>
  {
    const pinned = OvertureRegionalAdmissionSchema.parse(inputData);
    return Promise.resolve({
      admission: pinned,
      operationId: `${runId}:${pinned.fingerprint}`,
      startedAt: new Date().toISOString(),
    });
  }, { id: "overture-frozen-operation" })
    .then(Object.assign(scan, {
      description: "Scan the frozen city publication in confirmed batches",
      metadata: { pipeline: "overture-import" },
    })).then(complete).commit();
}
