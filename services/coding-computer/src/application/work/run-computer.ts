import type { ComputerEnd, ComputerFolder } from "../../domain/entities/work/computer-work.ts";
import type { IDoor } from "../../domain/repositories/work/i-door.ts";
import type { FileInFolder, IFolder } from "../../domain/repositories/work/i-folder.ts";
import type { ISpecialist } from "../../domain/repositories/work/i-specialist.ts";
import { instructionsFor } from "../../domain/services/instructions.ts";

export interface RunComputerDependencies
{
  readonly door: IDoor;
  readonly specialist: ISpecialist;
  /** Where the specialist works, with the files of the work and of the person. */
  readonly work: IFolder;
  /** Where the specialist keeps its conversations. */
  readonly threads: IFolder;
  readonly fileLimitBytes: number;
  readonly sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  readonly logError: (message: string, error: unknown) => void;
}

const aloneTries = 120;
/** The rule takes some time to hold on every connection, so it has to be seen more than once. */
const aloneInARow = 3;
const aliveMs = 30_000;
/** The files that go and come at the same time. */
const together = 8;

async function inBatches<Item>(items: readonly Item[], one: (item: Item) => Promise<void>): Promise<void>
{
  for (let start = 0; start < items.length; start += together)
  {
    await Promise.all(items.slice(start, start + together).map(one));
  }
}

async function waitUntilAlone({ door, sleep }: RunComputerDependencies): Promise<void>
{
  let inARow = 0;
  for (let tries = 0; tries < aloneTries; tries++)
  {
    inARow = await door.isAlone() ? inARow + 1 : 0;
    if (inARow === aloneInARow) return;
    await sleep(1_000);
  }
  throw new Error("The network rule never held, so nothing was started");
}

/** Says that the computer is alive until it ends, and stops the work when the service says so. */
async function keepAlive(
  { door, logError, sleep }: RunComputerDependencies,
  stop: AbortController,
  ended: AbortSignal,
): Promise<void>
{
  while (!ended.aborted)
  {
    try
    {
      if (!await door.alive()) stop.abort();
    }
    catch (error)
    {
      logError("A sign of life did not arrive", error);
    }
    await sleep(aliveMs, ended);
  }
}

/** Gives a file to the service; false when it is too large for it. */
async function give(
  { door, fileLimitBytes }: RunComputerDependencies,
  from: IFolder,
  { bytes, path }: FileInFolder,
  folder: ComputerFolder,
  place: string,
): Promise<boolean>
{
  return bytes <= fileLimitBytes && await door.write(folder, place, await from.read(path));
}

/** Gives the files of `outputs/` back, and the names of those that are too large for it. */
async function giveOutputs(
  dependencies: RunComputerDependencies,
  files: readonly FileInFolder[],
): Promise<readonly string[]>
{
  const tooLarge: string[] = [];
  await inBatches(files.filter(({ path }) => path.startsWith("outputs/")), async (file) =>
  {
    const name = file.path.slice("outputs/".length).replaceAll("/", " - ");
    if (!await give(dependencies, dependencies.work, file, "outputs", name)) tooLarge.push(name);
  });
  return tooLarge;
}

/** Keeps what changed for the next piece of work: what came and what was given back go to `earlier/`. */
async function save(
  dependencies: RunComputerDependencies,
  files: readonly FileInFolder[],
  before: ReadonlyMap<string, string>,
): Promise<void>
{
  const { door, logError, work } = dependencies;
  const placed = files.map((file) => ({
    file,
    place: file.path.replace(/^(?:inputs|outputs)\//u, "earlier/"),
  }));
  const places = new Set(placed.map(({ place }) => place));
  // What is gone leaves first, and makes room.
  await inBatches(
    [...before.keys()].filter((path) => !places.has(path)),
    (path) => door.remove("saved", path),
  );
  await inBatches(
    placed.filter(({ file, place }) => before.get(place) !== file.version),
    async ({ file, place }) =>
    {
      if (!await give(dependencies, work, file, "saved", place))
      {
        logError("There was no room to keep a file", place);
      }
    },
  );
}

/** Keeps the last conversation, and only that one. */
async function saveThread(dependencies: RunComputerDependencies, before: readonly string[]): Promise<void>
{
  const { door, logError, threads } = dependencies;
  const last = [...await threads.list()].sort((one, other) => one.path < other.path ? -1 : 1).at(-1);
  if (last === undefined) return;
  await inBatches(before.filter((path) => path !== last.path), (path) => door.remove("thread", path));
  if (!await give(dependencies, threads, last, "thread", last.path))
  {
    logError("There was no room to keep the conversation", last.path);
  }
}

/** Does one piece of work, from finding out that the computer is closed to giving the result back. */
export async function runComputer(dependencies: RunComputerDependencies): Promise<ComputerEnd>
{
  const { door, logError, specialist, threads, work } = dependencies;
  await waitUntilAlone(dependencies);
  const found = await door.start();
  const stop = new AbortController();
  const ended = new AbortController();
  const alive = keepAlive(dependencies, stop, ended.signal);
  try
  {
    await inBatches(found.saved, async (path) => work.write(path, await door.read("saved", path)));
    const before = new Map((await work.list()).map(({ path, version }) => [path, version]));
    await inBatches(
      found.inputs,
      async (path) => work.write(`inputs/${path}`, await door.read("inputs", path)),
    );
    await inBatches(found.thread, async (path) => threads.write(path, await door.read("thread", path)));
    const end = await specialist.work(instructionsFor(found.task), found.thread.length > 0, stop.signal);
    const files = await work.list();
    const tooLarge = await giveOutputs(dependencies, files);
    try
    {
      await saveThread(dependencies, found.thread);
      await save(dependencies, files, before);
    }
    catch (error)
    {
      // The result matters more than what stays for the next time.
      logError("The files of the computer were not all kept", error);
    }
    const given = tooLarge.length === 0
      ? end
      : { ...end, text: `${end.text}\n\n[Too large to give back: ${tooLarge.join(", ")}]` };
    await door.end(given);
    return given;
  }
  catch (error)
  {
    logError("The work could not be done", error);
    const failed: ComputerEnd = { outcome: "FAILED", text: "" };
    await door.end(failed);
    return failed;
  }
  finally
  {
    ended.abort();
    await alive;
  }
}
