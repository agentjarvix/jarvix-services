// Reminders, Cities of the world, Providers and Coding each have this same file: change the four in the same commit.
import * as Sentry from "@sentry/node";

type SentryOptions = NonNullable<Parameters<typeof Sentry.init>[0]>;
type SentryErrorEvent = Parameters<NonNullable<SentryOptions["beforeSend"]>>[0];

/** What a report says besides the error: names from the code, never anything of a call or of a person. */
export type ErrorReportTags = Readonly<Record<string, string>>;

const withheld = "[withheld: it may repeat what was sent to the service; the frames show our own line]";

/**
 * Only what is named here goes: the type of the error, where in the code it happened, and our tags. What an error says
 * stays out, since a database or a schema repeats in it the value that it refused.
 */
function reportedEvent(event: SentryErrorEvent): SentryErrorEvent
{
  const { environment, event_id, exception, level, platform, release, sdk, server_name, tags, timestamp } =
    event;
  const values = (exception?.values ?? []).map(({ mechanism, stacktrace, type }) => ({
    value: withheld,
    ...(type === undefined ? {} : { type }),
    ...(stacktrace === undefined ? {} : { stacktrace }),
    ...(mechanism === undefined
      ? {}
      : { mechanism: { type: mechanism.type, handled: mechanism.handled ?? true } }),
  }));
  return {
    type: undefined,
    exception: { values },
    ...(environment === undefined ? {} : { environment }),
    ...(event_id === undefined ? {} : { event_id }),
    ...(level === undefined ? {} : { level }),
    ...(platform === undefined ? {} : { platform }),
    ...(release === undefined ? {} : { release }),
    ...(sdk === undefined ? {} : { sdk }),
    ...(server_name === undefined ? {} : { server_name }),
    ...(tags === undefined ? {} : { tags }),
    ...(timestamp === undefined ? {} : { timestamp }),
  };
}

/**
 * Sends this process's errors to Sentry: nothing outside a production image, and nothing without `SENTRY_DSN`. There
 * are no traces, logs or breadcrumbs, and none of Sentry's integrations that read a request. `SENTRY_RELEASE` names the
 * release. An error that nobody catches is sent too, and still ends the process as it did.
 */
export function startErrorReports(serverName: string, environment: NodeJS.ProcessEnv = process.env): void
{
  const dsn = environment["SENTRY_DSN"]?.trim();
  if (dsn === undefined || dsn === "" || environment["NODE_ENV"] !== "production") return;
  Sentry.init({
    dsn,
    environment: "production",
    serverName,
    defaultIntegrations: false,
    integrations: [
      Sentry.dedupeIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.contextLinesIntegration(),
      Sentry.onUncaughtExceptionIntegration(),
      Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
    ],
    maxBreadcrumbs: 0,
    beforeSend: reportedEvent,
  });
}

/** The code of an error of the database or of the network, which says what happened without any value. */
function codeOf(error: unknown): string | undefined
{
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" && /^[A-Z0-9_]{1,40}$/u.test(error.code) ? error.code : undefined;
}

/** Sends an error, and gives the id of its report, for the log. */
export function reportError(error: unknown, tags: ErrorReportTags): string
{
  const code = codeOf(error);
  return Sentry.captureException(error, { tags: { ...tags, ...(code === undefined ? {} : { code }) } });
}

/** Runs something, and reports the error that it fails with, which goes on to whoever called. */
export async function reporting<Result>(tags: ErrorReportTags, run: () => Promise<Result>): Promise<Result>
{
  try
  {
    return await run();
  }
  catch (error)
  {
    reportError(error, tags);
    throw error;
  }
}
