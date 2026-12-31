import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { BrowserSessions, SessionRefusalCode } from "../../application/browser-sessions.ts";
import type { SessionAction } from "../../domain/browser-session.ts";

/** A call carries an address, credentials or a form: a few kilobytes, never more. */
const maxBodyBytes = 64 * 1024;

const OpenBodySchema = z.strictObject({
  siteUrl: z.string().trim().min(1).max(2048),
  username: z.string().min(1).max(500),
  password: z.string().min(1).max(500),
  code: z.string().min(1).max(32).optional(),
});

const RefSchema = z.int().min(1).max(100000);

const ActionBodySchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({ action: z.literal("follow"), ref: RefSchema }),
  z.strictObject({ action: z.literal("type"), ref: RefSchema, text: z.string().max(10000) }),
  z.strictObject({ action: z.literal("choose"), ref: RefSchema, option: z.string().min(1).max(500) }),
  z.strictObject({ action: z.literal("back") }),
  z.strictObject({
    action: z.literal("submit"),
    fields: z.array(z.strictObject({ ref: RefSchema, value: z.string().max(10000) })).max(100),
    button: z.strictObject({ ref: RefSchema }),
  }),
]);

/** The HTTP status each code is told with; the Runtime reads the `code` in the body. */
const statusOf: Readonly<Record<SessionRefusalCode, number>> = {
  BUSY: 503,
  LEAVING: 503,
  UNKNOWN_SESSION: 404,
  SESSION_BUSY: 409,
  INVALID_REQUEST: 400,
  UNKNOWN_REF: 422,
  TOO_LARGE: 422,
  WRONG_CREDENTIALS: 422,
  CODE_NEEDED: 422,
  NO_SIGN_IN_FORM: 422,
  SIGNED_OUT: 422,
  OFF_SITE: 422,
  NOT_SENT: 422,
  SITE_ERROR: 502,
  MAY_HAVE_BEEN_SENT: 502,
};

function send(response: ServerResponse, status: number, body?: unknown): void
{
  if (body === undefined)
  {
    response.writeHead(status).end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** The JSON body of a call, or null when it is too big or is not JSON. */
async function readJson(request: IncomingMessage): Promise<unknown>
{
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request)
  {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += piece.length;
    if (size > maxBodyBytes) return null;
    chunks.push(piece);
  }
  try
  {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed;
  }
  catch
  {
    return null;
  }
}

/** The pieces of a path under /sessions. */
interface SessionPathParts
{
  readonly id: string | null;
  readonly actions: boolean;
}

/** The pieces of a path under /sessions, or null when it is none of the three. */
function sessionPath(pathname: string): SessionPathParts | null
{
  if (pathname === "/sessions") return { id: null, actions: false };
  const match = /^\/sessions\/([A-Za-z0-9_-]{1,64})(\/actions)?$/u.exec(pathname);
  if (match === null) return null;
  return { id: match[1] ?? null, actions: match[2] !== undefined };
}

/** Whether a path is one of the session calls, so that the door can tell who may make them. */
export function isSessionPath(pathname: string): boolean
{
  return sessionPath(pathname) !== null;
}

/**
 * The session calls, for a caller already known: open and sign in, one action, and end. Nothing here logs a body: the
 * sign-in carries a password and a code, and they are not stored.
 */
export async function answerSessionCall(
  sessions: BrowserSessions,
  caller: string,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  signal: AbortSignal,
): Promise<void>
{
  const path = sessionPath(pathname);
  if (path === null)
  {
    send(response, 404);
    return;
  }
  const method = request.method ?? "GET";
  if (path.id === null && method === "POST")
  {
    const parsed = OpenBodySchema.safeParse(await readJson(request));
    if (!parsed.success)
    {
      send(response, 400, { code: "INVALID_REQUEST" });
      return;
    }
    const opened = await sessions.open(caller, parsed.data, signal);
    if (opened.status === "REFUSED")
    {
      send(response, statusOf[opened.code], { code: opened.code });
      return;
    }
    send(response, 200, { sessionId: opened.sessionId, pod: opened.pod, page: opened.page });
    return;
  }
  if (path.id !== null && path.actions && method === "POST")
  {
    const parsed = ActionBodySchema.safeParse(await readJson(request));
    if (!parsed.success)
    {
      send(response, 400, { code: "INVALID_REQUEST" });
      return;
    }
    const action: SessionAction = parsed.data;
    const done = await sessions.act(caller, path.id, action, signal);
    if (done.status === "REFUSED")
    {
      send(
        response,
        statusOf[done.code],
        done.reason === undefined
          ? { code: done.code }
          : { code: done.code, reason: done.reason },
      );
      return;
    }
    send(response, 200, done.sent ? { page: done.page, sent: true } : { page: done.page });
    return;
  }
  if (path.id !== null && !path.actions && method === "DELETE")
  {
    await sessions.close(caller, path.id);
    send(response, 204);
    return;
  }
  send(response, 405);
}
