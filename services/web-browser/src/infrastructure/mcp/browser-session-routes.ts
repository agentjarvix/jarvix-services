import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type {
  BrowserSessions,
  SessionRefusalCode,
  SessionRefused,
} from "../../application/browser-sessions.ts";
import type { SessionAction, SiteStart } from "../../domain/browser-session.ts";
import type { MachineUse, PlaceOwner } from "../../domain/repositories/i-browser-line.ts";

/** A call carries an address, credentials or a form: a few kilobytes, never more. */
const maxBodyBytes = 64 * 1024;

/** What asks for a place: nothing of the site or of its sign-in, which come only once there is a place. */
const OpenBodySchema = z.strictObject({
  /** The most sessions the tenant may have at once; the service's own setting when it is not said. */
  tenantMost: z.int().min(1).max(1000).optional(),
  /** The same for the person in the header, when the session is for one. */
  personMost: z.int().min(1).max(1000).optional(),
});

const AddressSchema = z.string().trim().min(1).max(2048);

/** The site, with its sign-in or, when it has none, alone. */
const SignInBodySchema = z.union([
  z.strictObject({ siteUrl: AddressSchema }),
  z.strictObject({
    siteUrl: AddressSchema,
    username: z.string().min(1).max(500),
    password: z.string().min(1).max(500),
    code: z.string().min(1).max(32).optional(),
  }),
]);

function siteStart(body: z.infer<typeof SignInBodySchema>): SiteStart
{
  if (!("username" in body)) return { siteUrl: body.siteUrl, signIn: null };
  const { siteUrl, ...signIn } = body;
  return { siteUrl, signIn };
}

const RefSchema = z.int().min(1).max(100000);

const FieldsSchema = z.array(z.strictObject({ ref: RefSchema, value: z.string().max(10000) })).max(100);

const ButtonSchema = z.strictObject({ ref: RefSchema });

const FormSchema = z.strictObject({
  origin: z.string().max(2048),
  path: z.string().max(10000),
  target: z.string().max(10000),
  button: z.string().max(10000),
  fields: z.array(z.strictObject({ name: z.string().max(1000), required: z.boolean() })).max(1000),
});

const ActionBodySchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({ action: z.literal("open"), url: AddressSchema }),
  z.strictObject({ action: z.literal("follow"), ref: RefSchema }),
  z.strictObject({ action: z.literal("search"), fields: FieldsSchema.min(1) }),
  z.strictObject({ action: z.literal("form"), button: ButtonSchema, fields: FieldsSchema.optional() }),
  z.strictObject({ action: z.literal("type"), ref: RefSchema, text: z.string().max(10000) }),
  z.strictObject({ action: z.literal("choose"), ref: RefSchema, option: z.string().min(1).max(500) }),
  z.strictObject({ action: z.literal("back") }),
  z.strictObject({
    action: z.literal("submit"),
    fields: FieldsSchema,
    button: ButtonSchema,
    form: FormSchema,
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
  BLOCKED_SEND: 422,
  NAVIGATED: 422,
  NOT_A_SEARCH: 422,
  PAGE_LIMIT: 422,
  NOT_SENT: 422,
  SITE_ERROR: 502,
  MAY_HAVE_BEEN_SENT: 502,
};

export function send(response: ServerResponse, status: number, body?: unknown): void
{
  if (body === undefined)
  {
    response.writeHead(status).end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** A refusal as its body: the code, and what else it says. */
function refuse(response: ServerResponse, refused: SessionRefused): void
{
  const { status: _status, ...body } = refused;
  send(response, statusOf[refused.code], body);
}

function sendUse(response: ServerResponse, use: MachineUse | null): void
{
  if (use === null) send(response, 404, { code: "UNKNOWN_SESSION" });
  else send(response, 200, use);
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

type SessionStep = "sign-in" | "actions" | "use";

const SessionStepSchema = z.enum(["sign-in", "actions", "use"]);

/** The pieces of a path under /sessions. */
interface SessionPathParts
{
  readonly id: string | null;
  readonly step: SessionStep | null;
}

/** The pieces of a path under /sessions, or null when it is none of them. */
function sessionPath(pathname: string): SessionPathParts | null
{
  if (pathname === "/sessions") return { id: null, step: null };
  const match = /^\/sessions\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\/(sign-in|actions|use))?$/u
    .exec(pathname);
  if (match === null) return null;
  return { id: match[1] ?? null, step: SessionStepSchema.safeParse(match[2]).data ?? null };
}

/** Whether a path is one of the session calls, so that the door can tell who may make them. */
export function isSessionPath(pathname: string): boolean
{
  return sessionPath(pathname) !== null;
}

/**
 * The session calls, for a caller already known: wait for a place, sign in, one action, end, and ask how long one was
 * held. Nothing here logs a body: the sign-in carries a password and a code, and they are not stored.
 */
export async function answerSessionCall(
  sessions: BrowserSessions,
  owner: PlaceOwner,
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
  const caller = owner.clientId;
  if (path.id === null && method === "POST")
  {
    const parsed = OpenBodySchema.safeParse(await readJson(request));
    if (!parsed.success)
    {
      send(response, 400, { code: "INVALID_REQUEST" });
      return;
    }
    const opened = await sessions.open(owner, parsed.data, signal);
    if (opened.status === "REFUSED")
    {
      refuse(response, opened);
      return;
    }
    send(response, 200, { sessionId: opened.sessionId, pod: opened.pod });
    return;
  }
  if (path.id !== null && path.step === "sign-in" && method === "POST")
  {
    const parsed = SignInBodySchema.safeParse(await readJson(request));
    if (!parsed.success)
    {
      send(response, 400, { code: "INVALID_REQUEST" });
      return;
    }
    const signedIn = await sessions.signIn(caller, path.id, siteStart(parsed.data), signal);
    if (signedIn.status === "REFUSED")
    {
      refuse(response, signedIn);
      return;
    }
    send(response, 200, { page: signedIn.page });
    return;
  }
  if (path.id !== null && path.step === "use" && method === "GET")
  {
    sendUse(response, await sessions.useOf(caller, path.id));
    return;
  }
  if (path.id !== null && path.step === "actions" && method === "POST")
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
      refuse(response, done);
      return;
    }
    const { status: _status, sent, httpStatus, details, ...body } = done;
    send(response, 200, {
      ...body,
      ...details,
      ...(httpStatus === undefined ? {} : { status: httpStatus }),
      ...(sent ? { sent } : {}),
    });
    return;
  }
  if (path.id !== null && path.step === null && method === "DELETE")
  {
    sendUse(response, await sessions.close(caller, path.id));
    return;
  }
  send(response, 405);
}
