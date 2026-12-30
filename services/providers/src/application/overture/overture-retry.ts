import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { ProviderStorageError } from "../../domain/exceptions/provider/provider-storage-error.ts";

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
