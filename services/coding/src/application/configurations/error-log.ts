/** Logs an error with what was being done, which is a text of the code, and the work that it was for. */
export type ErrorLog = (message: string, error: unknown, workId?: string) => void;

export interface ErrorLogDependencies
{
  readonly write: (fields: Readonly<Record<string, unknown>>, message: string) => void;
  /** Sends the error, and gives the id of its report. */
  readonly report: (error: unknown, operation: string) => string;
  readonly now: () => number;
}

/** What fails at every pass, as everything does without the database, is not told again before this. */
const quietMs = 60_000;

/**
 * Every error is logged by its name alone, since what it says may repeat what a person sent. Its report goes too, unless
 * the same thing failed less than a minute ago.
 */
export function errorLog({ now, report, write }: ErrorLogDependencies): ErrorLog
{
  const reported = new Map<string, number>();
  return (message, error, workId) =>
  {
    const name = error instanceof Error ? error.name : typeof error;
    const kind = `${message}: ${name}`;
    const isNews = now() - (reported.get(kind) ?? -Infinity) >= quietMs;
    if (isNews) reported.set(kind, now());
    write({
      error: name,
      ...(workId === undefined ? {} : { workId }),
      ...(isNews ? { report: report(error, message) } : {}),
    }, message);
  };
}
