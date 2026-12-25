import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import type { Logger } from "pino";
import { z } from "zod";
import { causeChain } from "../pipelines/failure-causes.ts";
import {
  overtureBackoffMilliseconds,
  overtureFailure,
  recoveryWindowMilliseconds,
  regionIdOf,
} from "./overture-retry.ts";

export type OvertureRecoverableOperation<Input, Output> = (
  input: Input,
  signal: AbortSignal,
) => Promise<Output>;

const OvertureRecoveryStateSchema = z.strictObject({
  startedAt: z.number().nonnegative(),
  attempt: z.int().nonnegative(),
  waitMilliseconds: z.number().nonnegative(),
  pausedAt: z.number().nonnegative().optional(),
});

/** Builds native steps/loop/sleep; Mastra owns every checkpoint, timer and restart. */
export function createOvertureRecoveryWorkflow<Input, Output>(
  id: string,
  inputSchema: z.ZodType<Input>,
  outputSchema: z.ZodType<Output>,
  operation: OvertureRecoverableOperation<Input, Output>,
  logger: Logger,
)
{
  const ProgressSchema = OvertureRecoveryStateSchema.extend({
    input: inputSchema.nonoptional(),
    value: outputSchema.optional(),
  });
  type RecoveryProgress = z.output<typeof ProgressSchema>;
  const attempt = createStep({
    id: "attempt-operation",
    inputSchema: ProgressSchema,
    outputSchema: ProgressSchema,
    execute: async ({ inputData, abortSignal, runId }): Promise<RecoveryProgress> =>
    {
      abortSignal.throwIfAborted();
      const attemptStartedAt = Date.now();
      const startedAt = inputData.startedAt
        + (inputData.pausedAt === undefined ? 0 : Math.max(0, attemptStartedAt - inputData.pausedAt));
      try
      {
        const value: unknown = await operation(inputData.input, abortSignal);
        abortSignal.throwIfAborted();
        if (value === undefined) throw new OvertureImportError("OVERTURE_STEP_RESULT_INVALID");
        return ProgressSchema.parse({
          ...inputData,
          startedAt,
          pausedAt: undefined,
          value,
          waitMilliseconds: 0,
        });
      }
      catch (error)
      {
        abortSignal.throwIfAborted();
        const failure = overtureFailure(error);
        if (failure === null) throw error;
        const failureCode = failure.failureCode;
        logger.warn({
          event: "overture_step_failed",
          stage: id,
          attempt: inputData.attempt,
          failureCode,
          runId,
          regionId: regionIdOf(inputData.input),
          causes: causeChain(failure.error),
          err: failure.error,
        });
        if (!failure.error.retryable) throw failure.error;
        if (failureCode === "OVERTURE_CONTROL_PAUSED")
        {
          return ProgressSchema.parse({
            ...inputData,
            startedAt,
            pausedAt: attemptStartedAt,
            waitMilliseconds: 1000,
          });
        }
        const remaining = startedAt + recoveryWindowMilliseconds - Date.now();
        if (remaining <= 0)
        {
          const expired = new OvertureImportError("OVERTURE_RECOVERY_EXPIRED");
          expired.cause = failure.error;
          throw expired;
        }
        const waitMilliseconds = overtureBackoffMilliseconds(failureCode, inputData.attempt, remaining);
        return ProgressSchema.parse({
          ...inputData,
          startedAt,
          pausedAt: undefined,
          attempt: inputData.attempt + 1,
          waitMilliseconds,
        });
      }
    },
  });
  const iteration = createWorkflow({
    id: `${id}-attempt`,
    inputSchema: ProgressSchema,
    outputSchema: ProgressSchema,
    retryConfig: { attempts: 0, delay: 0 },
  }).then(attempt).sleep(({ inputData }) => Promise.resolve(inputData.waitMilliseconds), {
    id: "recovery-backoff",
  }).commit();
  const finish = createStep({
    id: "complete-operation",
    inputSchema: ProgressSchema,
    outputSchema,
    execute: ({ inputData }) => Promise.resolve(outputSchema.parse(inputData.value)),
  });
  return createWorkflow({ id, inputSchema, outputSchema, retryConfig: { attempts: 0, delay: 0 } })
    .map(
      ({ inputData }): Promise<RecoveryProgress> =>
        Promise.resolve(
          ProgressSchema.parse({ input: inputData, startedAt: Date.now(), attempt: 0, waitMilliseconds: 0 }),
        ),
      { id: "start-recovery-window" },
    )
    .dountil(
      Object.assign(iteration, {
        description: "Attempt one OVERTURE operation and retain its recovery delay",
        metadata: { source: "OVERTURE", operation: id },
      }),
      ({ inputData }) => Promise.resolve(ProgressSchema.parse(inputData).value !== undefined),
    )
    .then(finish).commit();
}
