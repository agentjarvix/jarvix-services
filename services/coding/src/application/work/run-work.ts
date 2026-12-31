import { z } from "zod";
import type { WorkRequest } from "../../domain/entities/line/work-request.ts";
import type { WorkResult } from "../../domain/entities/work/work-result.ts";
import type { IWorkLine } from "../../domain/repositories/line/i-work-line.ts";
import type { IComputers } from "../../domain/repositories/work/i-computers.ts";
import type { IObjectStorage } from "../../domain/repositories/work/i-object-storage.ts";
import type { IRuntimeWorks } from "../../domain/repositories/work/i-runtime-works.ts";
import { tokenHash } from "../../domain/services/token-hash.ts";
import { workFilePlaces } from "../../domain/services/work-files.ts";
import { startSeconds } from "../line/serve-line.ts";

export interface RunWorkDependencies
{
  readonly line: IWorkLine;
  readonly storage: IObjectStorage;
  readonly computers: IComputers;
  readonly runtime: IRuntimeWorks;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly logError: (message: string, error: unknown) => void;
}

/** What a computer has after its time is over, to save the files and give back what it managed to do. */
const savingSeconds = 300;
const startTries = 3;
/** How many ended works a pod settles at a time. */
const settleSize = 10;
const settlePauseMs = 5_000;

const ResultSchema = z.object({
  text: z.string(),
  files: z.array(z.object({ name: z.string(), contentType: z.string(), bytes: z.int() })),
});

async function startComputer(
  { computers, line, runtime }: RunWorkDependencies,
  request: WorkRequest,
): Promise<boolean>
{
  const limitSeconds = startSeconds + request.limits.timeLimitSeconds;
  const token = await runtime.token(request.id, limitSeconds);
  if (token === null || !await line.expectToken(request, tokenHash(token))) return false;
  await computers.start({ workId: request.id, token, longestSeconds: limitSeconds + savingSeconds });
  return true;
}

/** Starts the computer of a request that got a place. When it can't, the request ends and its place is free again. */
export async function beginWork(dependencies: RunWorkDependencies, request: WorkRequest): Promise<void>
{
  const { line, logError, sleep } = dependencies;
  try
  {
    for (let tries = 1; tries <= startTries; tries++)
    {
      try
      {
        if (await startComputer(dependencies, request)) return;
        break;
      }
      catch (error)
      {
        logError(`The computer of the work ${request.id} did not start, try ${String(tries)}`, error);
        if (tries < startTries) await sleep(2_000 * tries);
      }
    }
    await line.end(request, "COULD_NOT_START");
  }
  catch (error)
  {
    // The line ends it by itself, for not having started in time.
    logError(`The work ${request.id} could not be ended`, error);
  }
}

async function resultOf(storage: IObjectStorage, { id, personId, scope }: WorkRequest): Promise<WorkResult>
{
  const kept = personId === null ? null : await storage.get(workFilePlaces(scope, personId, id).result);
  if (kept === null) return { text: "", files: [] };
  return ResultSchema.parse(JSON.parse(Buffer.from(kept.bytes).toString("utf8")));
}

/** Takes the computers of the ended works away and gives their results back. One that fails comes back later. */
export async function settleWorks(dependencies: RunWorkDependencies): Promise<number>
{
  const { computers, line, logError, runtime, storage } = dependencies;
  const ended = await line.takeUnsettled(settleSize);
  await Promise.all(ended.map(async (request) =>
  {
    try
    {
      // The result does not wait for the computer to be gone, which only has to be seen before it is settled.
      const isGone = await computers.remove(request.id);
      await runtime.giveResult(request.id, request.outcome ?? "FAILED", await resultOf(storage, request));
      if (isGone || await computers.remove(request.id)) await line.settled(request);
    }
    catch (error)
    {
      logError(`The work ${request.id} could not be settled`, error);
    }
  }));
  return ended.length;
}

/** Settles what ended until it is stopped. Every pod runs one of these. */
export async function serveSettling(
  dependencies: RunWorkDependencies,
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<void>
{
  while (!signal.aborted)
  {
    let taken = 0;
    try
    {
      taken = await settleWorks(dependencies);
    }
    catch (error)
    {
      dependencies.logError("The ended works could not be looked at", error);
    }
    if (taken < settleSize) await wait(settlePauseMs, signal);
  }
}
