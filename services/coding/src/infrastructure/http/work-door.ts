import {
  AccessKeysUnavailable,
  AccessRefused,
  type AccessVerifier,
  CallerHeaderInvalid,
  CallerRefused,
  readServiceCaller,
  type ServiceCaller,
} from "@agentjarvix/sdk/access";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import type { IWorks } from "../../application/work/work-contract.ts";
import { isFileName } from "../../domain/services/work-files.ts";
import {
  answered,
  answerFile,
  answerJson,
  bearer,
  CallRefused,
  decoded,
  header,
  problemsOf,
  readFileBody,
  readJson,
} from "./http-calls.ts";

export interface WorkDoorDependencies
{
  readonly verify: AccessVerifier;
  /** The client ids trusted to name any platform, as the Runtime is; from configuration. */
  readonly trustedClients: ReadonlySet<string>;
  readonly works: IWorks;
  readonly fileLimitBytes: number;
  readonly logError: (message: string, error: unknown) => void;
}

/** A caller that names its tenant next to its agent. */
interface WorkCaller extends ServiceCaller
{
  readonly tenantId: string;
}

const bodyLimitBytes = 1024 * 1024;
const usagePageSize = 1000;

const WorkBodySchema = z.strictObject({
  personId: z.string().min(1).max(200),
  task: z.string().trim().min(1).max(200_000),
  tenantMost: z.int().positive().optional(),
  timeLimitSeconds: z.int().min(60).max(24 * 3600).optional(),
});
const PeopleBodySchema = z.strictObject({ personIds: z.array(z.string().min(1).max(200)).min(1).max(1000) });
const WorkIdSchema = z.uuid();
const TimeSchema = z.iso.datetime();
const CursorSchema = z.tuple([TimeSchema, z.uuid()]);

/** What a value has to be, or the refusal of the call. */
function valid<Value>(schema: z.ZodType<Value>, value: unknown): Value
{
  const read = schema.safeParse(value);
  if (read.success) return read.data;
  throw new CallRefused(400, problemsOf(read.error));
}

function cursorOf(after: string): z.infer<typeof CursorSchema>
{
  let read: unknown;
  try
  {
    read = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
  }
  catch
  {
    throw new CallRefused(400, "`after` is not one that this service gave");
  }
  return valid(CursorSchema, read);
}

/** Who calls, as its access says. */
async function clientOf(request: IncomingMessage, { verify }: WorkDoorDependencies): Promise<string>
{
  try
  {
    return await verify(bearer(request));
  }
  catch (error)
  {
    if (error instanceof AccessRefused) throw new CallRefused(401, "The access was refused");
    if (error instanceof AccessKeysUnavailable) throw new CallRefused(503, "The access can't be checked now");
    throw error;
  }
}

/** The stand-in for the tenant and the agent of a call that is of all of them, which its headers do not name. */
const everyAgent = new Map([["x-jarvix-tenant", "every"], ["x-jarvix-agent", "every"]]);

/** For whom a call is made. `unnamed` has the headers that a call of the whole platform does not send. */
function callerOf(
  request: IncomingMessage,
  client: string,
  { trustedClients }: WorkDoorDependencies,
  unnamed: ReadonlyMap<string, string> = new Map(),
): WorkCaller
{
  try
  {
    const caller = readServiceCaller(
      {
        get: (name) => header(request, name.toLowerCase()) ?? unnamed.get(name) ?? null,
      },
      { platformId: client, trusted: trustedClients.has(client) },
    );
    // The headers of before named the agent as the tenant, and one is never read as the other.
    if (caller.tenantId === undefined) throw new CallerHeaderInvalid("x-jarvix-agent");
    return { ...caller, tenantId: caller.tenantId };
  }
  catch (error)
  {
    if (error instanceof CallerRefused) throw new CallRefused(403, "Not for this platform");
    if (error instanceof CallerHeaderInvalid) throw new CallRefused(400, error.message);
    throw error;
  }
}

async function answerUsage(
  { works }: WorkDoorDependencies,
  platformId: string,
  query: URLSearchParams,
  response: ServerResponse,
): Promise<void>
{
  const after = query.get("after");
  const cursor = after === null ? null : cursorOf(after);
  const items = await works.usage({
    platformId,
    from: valid(TimeSchema, query.get("from")),
    to: valid(TimeSchema, query.get("to")),
    ...(cursor === null ? {} : { after: { finishedAt: cursor[0], requestId: cursor[1] } }),
    most: usagePageSize,
  });
  const last = items.at(-1);
  const next = last === undefined || items.length < usagePageSize
    ? {}
    : { next: Buffer.from(JSON.stringify([last.finishedAt, last.requestId])).toString("base64url") };
  answerJson(response, 200, { items: items.map((item) => ({ ...item, kind: "coding" })), ...next });
}

async function answerWorkFile(
  { fileLimitBytes, works }: WorkDoorDependencies,
  { agentId, personId, platformId, tenantId }: WorkCaller,
  workId: string,
  name: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void>
{
  const scope = { platformId, tenantId, agentId };
  if (!isFileName(name)) throw new CallRefused(400, "The name of the file is not valid");
  if (request.method === "GET")
  {
    answerFile(response, await works.output(scope, workId, name));
    return;
  }
  if (request.method !== "PUT") throw new CallRefused(405, "Only GET and PUT");
  if (personId === undefined) throw new CallRefused(400, "x-jarvix-person is required");
  await works.putInput(scope, personId, workId, name, await readFileBody(request, fileLimitBytes));
  response.writeHead(204).end();
}

async function answer(
  dependencies: WorkDoorDependencies,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void>
{
  const { works } = dependencies;
  const url = new URL(request.url ?? "/", "http://localhost");
  const route = `${request.method ?? ""} ${url.pathname}`;
  const client = await clientOf(request, dependencies);
  if (route === "GET /usage")
  {
    const { platformId } = callerOf(request, client, dependencies, everyAgent);
    await answerUsage(dependencies, platformId, url.searchParams, response);
    return;
  }
  const caller = callerOf(request, client, dependencies);
  const scope = { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId };
  if (route === "POST /erase-person")
  {
    await works.erasePeople(
      scope,
      valid(PeopleBodySchema, await readJson(request, bodyLimitBytes)).personIds,
    );
    response.writeHead(204).end();
    return;
  }
  if (route === "POST /erase-agent")
  {
    // The headers already say which one, and there is nothing else to say.
    await works.eraseAgent(scope);
    response.writeHead(204).end();
    return;
  }
  const match = /^\/works\/([^/]+)(?:\/files\/([^/]+))?$/u.exec(url.pathname);
  if (match?.[1] === undefined) throw new CallRefused(404, "There is no such address");
  const workId = valid(WorkIdSchema, match[1]);
  if (match[2] !== undefined)
  {
    await answerWorkFile(dependencies, caller, workId, decoded(match[2]), request, response);
    return;
  }
  if (request.method !== "POST") throw new CallRefused(405, "Only POST");
  const { personId, task, tenantMost, timeLimitSeconds } = valid(
    WorkBodySchema,
    await readJson(request, bodyLimitBytes),
  );
  const state = await works.give({
    scope,
    id: workId,
    personId,
    task,
    ...(tenantMost === undefined ? {} : { tenantMost }),
    ...(timeLimitSeconds === undefined ? {} : { timeLimitSeconds }),
  });
  answerJson(response, 200, { state });
}

/** The door of the platforms' side: the Runtime gives the works here. A computer never reaches it. */
export function workDoor(dependencies: WorkDoorDependencies): Server
{
  // A caller sends the headers of its person, groups and members: the default 16 KB is too small for them.
  return createServer({ maxHeaderSize: 64 * 1024 }, (request, response) =>
  {
    if (request.url === "/ready")
    {
      response.writeHead(200).end();
      return;
    }
    answered(response, dependencies.logError, answer(dependencies, request, response));
  });
}
