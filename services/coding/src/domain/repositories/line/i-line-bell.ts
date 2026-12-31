/** Tells a pod that the line changed: a request came in, or a place was freed. */
export interface ILineBell
{
  /** Comes back when the line changed since the last time, when `milliseconds` have passed, or when it is stopped. */
  wait(milliseconds: number, signal: AbortSignal): Promise<void>;
}
