import pino, { type DestinationStream, type Logger } from "pino";
import { z } from "zod";
import { errorName } from "../pipelines/failure-causes.ts";

/** The number that pino gives to `error`. */
const errorLevel = 50;

/** An error as Providers logs it. */
const LoggedFailureSchema = z.looseObject({ event: z.string(), err: z.instanceof(Error) });

/** Where a logged error is sent, whole, to be seen, tagged with the `event` it was logged with. */
export type FailureReport = (error: Error, tags: Readonly<Record<string, string>>) => void;

export interface ProvidersLoggerOptions
{
  readonly name: string;
  readonly level: string;
  /** When given, every error logged with `event` and `err` is sent here, whole, before the line is written. */
  readonly report?: FailureReport;
  readonly destination?: DestinationStream;
}

/** The error a log call carries: its first argument itself, or that argument's `err`. */
function loggedError(first: unknown): unknown
{
  if (first instanceof Error) return first;
  return typeof first === "object" && first !== null && "err" in first ? first.err : undefined;
}

/**
 * The logger of a Providers process. A line carries only the name of a logged error, never its text, which can hold
 * what someone typed or what an outside service answered: the `err` serializer keeps the name, and a call with no
 * message of its own gets the name as its message, since pino would otherwise copy the error's text there. pino calls
 * `logMethod` before it serializes, so `report` still gets the whole error, and the error report withholds the text on
 * its own.
 */
export function providersLogger(options: ProvidersLoggerOptions): Logger
{
  const { report } = options;
  return pino({
    name: options.name,
    level: options.level,
    serializers: { err: errorName },
    hooks: {
      logMethod(entry, method, level): void
      {
        const failure = LoggedFailureSchema.safeParse(entry[0]);
        if (report !== undefined && failure.success && level >= errorLevel)
        {
          report(failure.data.err, { event: failure.data.event });
        }
        const error = loggedError(entry[0]);
        if (error instanceof Error && entry.length === 1)
        {
          method.apply(this, [entry[0], errorName(error)]);
          return;
        }
        method.apply(this, entry);
      },
    },
  }, options.destination);
}
