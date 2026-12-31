import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { IComputerDesk, ModelCall } from "../../application/work/work-contract.ts";
import type { WorkRequest } from "../../domain/entities/line/work-request.ts";
import { isFileName, isFilePath } from "../../domain/services/work-files.ts";
import {
  answered,
  answerFile,
  answerJson,
  bearer,
  CallRefused,
  decoded,
  problemsOf,
  readFileBody,
  readJson,
} from "./http-calls.ts";

export interface ComputerDoorDependencies
{
  readonly desk: IComputerDesk;
  readonly callModel: ModelCall;
  readonly fileLimitBytes: number;
  readonly logError: (message: string, error: unknown) => void;
}

const bodyLimitBytes = 1024 * 1024;

const FolderSchema = z.enum(["inputs", "outputs", "saved", "thread"]);
const EndSchema = z.strictObject({
  outcome: z.enum([
    "DONE",
    "TIME_LIMIT",
    "MONEY_LIMIT",
    "ACCOUNT_USED_UP",
    "ACCOUNT_BUSY",
    "COULD_NOT_START",
    "FAILED",
  ]),
  text: z.string().max(500_000),
});
const ModelRefusalSchema = z.object({
  code: z.enum(["WORK_LIMIT_REACHED", "ACCOUNT_USED_UP", "ACCOUNT_BUSY"]),
});

async function refusalOf(answer: Response): Promise<string | null>
{
  try
  {
    return ModelRefusalSchema.safeParse(await answer.json()).data?.code ?? null;
  }
  catch
  {
    return null;
  }
}

/**
 * Passes a call on to the model and its answer back, as it comes. A limit is always answered as a 403, whatever the
 * Runtime's status: the specialist says the reason of a 403, and takes the reason away from a 429.
 */
async function answerModel(
  callModel: ModelCall,
  token: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void>
{
  const gone = new AbortController();
  response.on("close", () => gone.abort());
  try
  {
    const answer = await callModel(token, request, gone.signal);
    if (!answer.ok || answer.body === null)
    {
      const code = await refusalOf(answer);
      if (code === null)
      {
        throw new CallRefused(answer.ok ? 502 : answer.status, "The model could not be called");
      }
      answerJson(response, 403, { error: { code, message: code } });
      return;
    }
    response.writeHead(answer.status, {
      "content-type": answer.headers.get("content-type") ?? "text/event-stream",
    });
    await pipeline(answer.body, response);
  }
  catch (error)
  {
    // The computer went away before the end of the answer, which is how it stops.
    if (!gone.signal.aborted) throw error;
  }
}

async function answerFiles(
  { desk, fileLimitBytes }: ComputerDoorDependencies,
  work: WorkRequest,
  folderName: string,
  path: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void>
{
  const folder = FolderSchema.safeParse(folderName).data;
  if (folder === undefined) throw new CallRefused(404, "There is no such folder");
  const isValid = folder === "inputs" || folder === "outputs" ? isFileName(path) : isFilePath(path);
  if (!isValid) throw new CallRefused(400, "The path of the file is not valid");
  if (request.method === "GET")
  {
    answerFile(response, await desk.read(work, folder, path));
    return;
  }
  if (folder === "inputs") throw new CallRefused(405, "What came with the work is not changed");
  if (request.method === "PUT")
  {
    if (!await desk.write(work, folder, path, await readFileBody(request, fileLimitBytes)))
    {
      throw new CallRefused(413, "No more can be kept for this person");
    }
  }
  else if (request.method === "DELETE") await desk.remove(work, folder, path);
  else throw new CallRefused(405, "Only GET, PUT and DELETE");
  response.writeHead(204).end();
}

async function answer(
  dependencies: ComputerDoorDependencies,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void>
{
  const { callModel, desk } = dependencies;
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  const token = bearer(request);
  const work = await desk.whose(token);
  if (work === null) throw new CallRefused(401, "This work is not running");
  const file = /^\/computer\/files\/([^/]+)\/(.+)$/u.exec(pathname);
  if (file?.[1] !== undefined && file[2] !== undefined)
  {
    const path = file[2].split("/").map(decoded);
    // A slash that came encoded would make another path of it.
    if (path.some((name) => name.includes("/")))
    {
      throw new CallRefused(400, "The path of the file is not valid");
    }
    await answerFiles(dependencies, work, file[1], path.join("/"), request, response);
    return;
  }
  switch (`${request.method ?? ""} ${pathname}`)
  {
    case "POST /computer/start":
    {
      const found = await desk.start(work);
      if (found === null) throw new CallRefused(409, "This work has already started");
      answerJson(response, 200, found);
      return;
    }
    case "POST /computer/alive":
      answerJson(response, 200, { goOn: await desk.isToGoOn(work) });
      return;
    case "POST /computer/end":
    {
      const end = EndSchema.safeParse(await readJson(request, bodyLimitBytes));
      if (!end.success) throw new CallRefused(400, problemsOf(end.error));
      await desk.end(work, end.data);
      response.writeHead(204).end();
      return;
    }
    case "POST /v1/responses":
      await answerModel(callModel, token, request, response);
      return;
    default:
      throw new CallRefused(404, "There is no such address");
  }
}

/** The door of the computers, and the only address that they reach. Each call is of the work that its token names. */
export function computerDoor(dependencies: ComputerDoorDependencies): Server
{
  return createServer((request, response) =>
  {
    if (request.url === "/ready")
    {
      response.writeHead(200).end();
      return;
    }
    answered(response, dependencies.logError, answer(dependencies, request, response));
  });
}
