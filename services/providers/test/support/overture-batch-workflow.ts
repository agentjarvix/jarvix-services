import { createStep, createWorkflow } from "@mastra/core/workflows";
import {
  ConfirmedOvertureBatchSchema,
  createOvertureBatchProcessor,
  OvertureBatchInputSchema,
} from "../../src/application/overture/overture-batch.ts";

/** One batch of the production processor as its own workflow, without the retry loop of the scan step. */
export function createOvertureBatchWorkflow(...args: Parameters<typeof createOvertureBatchProcessor>)
{
  const processor = createOvertureBatchProcessor(...args);
  const step = createStep({
    id: "process-overture-batch",
    inputSchema: OvertureBatchInputSchema,
    outputSchema: ConfirmedOvertureBatchSchema,
    execute: ({ inputData, abortSignal }) =>
      processor(OvertureBatchInputSchema.parse(inputData), abortSignal),
  });
  return createWorkflow({
    id: "overture-process-batch",
    inputSchema: OvertureBatchInputSchema,
    outputSchema: ConfirmedOvertureBatchSchema,
    retryConfig: { attempts: 0, delay: 0 },
  }).then(step).commit();
}
