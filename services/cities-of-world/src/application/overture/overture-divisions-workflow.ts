import { createStep, createWorkflow } from "@mastra/core/workflows";
import {
  OvertureDivisionReleaseSchema,
  type OvertureDivisionsOperations,
  overtureDivisionsWorkflowId,
  OverturePinnedReleaseSchema,
  OverturePublicationResultSchema,
  pinOvertureBridgeStepId,
  publishOvertureDivisionsStepId,
} from "./overture-divisions-contract.ts";

export function createOvertureDivisionsWorkflow(operations: OvertureDivisionsOperations)
{
  const pin = createStep({
    id: pinOvertureBridgeStepId,
    inputSchema: OvertureDivisionReleaseSchema,
    outputSchema: OverturePinnedReleaseSchema,
    execute: async ({ inputData, abortSignal }) => ({
      ...inputData,
      bridge: await operations.captureBridge(abortSignal),
    }),
  });
  const publish = createStep({
    id: publishOvertureDivisionsStepId,
    inputSchema: OverturePinnedReleaseSchema,
    outputSchema: OverturePublicationResultSchema,
    execute: ({ inputData, abortSignal }) => operations.publish(inputData, abortSignal),
  });
  return createWorkflow({
    id: overtureDivisionsWorkflowId,
    inputSchema: OvertureDivisionReleaseSchema,
    outputSchema: OverturePublicationResultSchema,
    retryConfig: { attempts: 0, delay: 0 },
  }).then(pin).then(publish).commit();
}
