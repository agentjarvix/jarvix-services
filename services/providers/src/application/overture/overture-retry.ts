import { OvertureImportError } from "@agentjarvix/sdk/overture";
import type { Logger } from "pino";
import { ProviderStorageError } from "../../domain/exceptions/provider/provider-storage-error.ts";
import { causeChain } from "../pipelines/failure-causes.ts";

export const recoveryWindowMilliseconds = 12 * 60 * 60 * 1000;

/**
 * The Region a stage works on, so a failure line says which city it belongs to. Stage inputs carry it at the top
 * (selection, publication plan), in their `selection` (boundary reads) or in their `admission` (batch stages).
 */
export function regionIdOf(input: unknown): string | undefined
{
  if (typeof input !== "object" || input === null) return undefined;
  if ("regionId" in input && typeof input.regionId === "string") return input.regionId;
  if ("selection" in input) return regionIdOf(input.selection);
  if ("admission" in input) return regionIdOf(input.admission);
  return undefined;
}

export interface OvertureFailure
{
  readonly error: OvertureImportError | ProviderStorageError;
  readonly failureCode: string;
}

/** The failures an Overture stage retries or reports; any other error is a defect and ends the run. */
export function overtureFailure(error: unknown): OvertureFailure | null
{
  if (error instanceof OvertureImportError) return { error, failureCode: error.code };
  if (error instanceof ProviderStorageError)
  {
    return { error, failureCode: "OVERTURE_PROVIDER_DEPENDENCY_FAILED" };
  }
  return null;
}

/** How long a retryable failure waits before the next attempt. */
export function overtureBackoffMilliseconds(failureCode: string, attempt: number, remaining: number): number
{
  if (failureCode === "OVERTURE_VERIFICATION_UNSTABLE") return Math.min(1000, remaining);
  const base = Math.min(30000 * 2 ** Math.min(attempt, 5), 900000);
  return Math.min(base * (1 + Math.random() * 0.2), 900000, remaining);
}

export interface OvertureRetryContext
{
  readonly stage: string;
  readonly runId: string;
  readonly input: unknown;
  readonly logger: Logger;
}

/** Wait that ends at once, with the abort reason, when the run is aborted. */
export function waitUnlessAborted(milliseconds: number, signal: AbortSignal): Promise<void>
{
  return new Promise<void>((resolve, reject) =>
  {
    if (signal.aborted)
    {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Overture wait aborted"));
      return;
    }
    const abort = (): void =>
    {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Overture wait aborted"));
    };
    const timer = setTimeout(() =>
    {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Runs one Overture stage and retries its retryable failures inside the step, so a stage persists one snapshot.
 * A restart resumes the run at this step and opens a new window. A paused control waits one second per attempt and
 * its time does not count toward the window. Every wait ends when the run is aborted.
 */
export async function retryOvertureOperation<Output>(
  operation: () => Promise<Output>,
  context: OvertureRetryContext,
  signal: AbortSignal,
): Promise<Output>
{
  let windowEnd = Date.now() + recoveryWindowMilliseconds;
  for (let attempt = 0;; attempt++)
  {
    signal.throwIfAborted();
    try
    {
      return await operation();
    }
    catch (error)
    {
      signal.throwIfAborted();
      const failure = overtureFailure(error);
      if (failure === null) throw error;
      context.logger.warn({
        event: "overture_step_failed",
        stage: context.stage,
        attempt,
        failureCode: failure.failureCode,
        runId: context.runId,
        regionId: regionIdOf(context.input),
        causes: causeChain(failure.error),
        err: failure.error,
      });
      if (!failure.error.retryable) throw failure.error;
      if (failure.failureCode === "OVERTURE_CONTROL_PAUSED")
      {
        windowEnd += 1000;
        await waitUnlessAborted(1000, signal);
        continue;
      }
      const remaining = windowEnd - Date.now();
      if (remaining <= 0)
      {
        const expired = new OvertureImportError("OVERTURE_RECOVERY_EXPIRED");
        expired.cause = failure.error;
        throw expired;
      }
      await waitUnlessAborted(overtureBackoffMilliseconds(failure.failureCode, attempt, remaining), signal);
    }
  }
}
