import type { WorkRequest } from "../../domain/entities/line/work-request.ts";
import type { WorkResult } from "../../domain/entities/work/work-result.ts";
import type { IWorkLine } from "../../domain/repositories/line/i-work-line.ts";
import type { IObjectStorage, StoredObject } from "../../domain/repositories/work/i-object-storage.ts";
import { tokenHash } from "../../domain/services/token-hash.ts";
import { type WorkFilePlaces, workFilePlaces } from "../../domain/services/work-files.ts";
import type { ComputerEnd, ComputerFolder, ComputerWork, IComputerDesk } from "./work-contract.ts";

function placesOf({ id, personId, scope }: WorkRequest): WorkFilePlaces
{
  if (personId === null) throw new Error("A running work always has a person");
  return workFilePlaces(scope, personId, id);
}

/** Serves the computers: each one sees only the files of its own work and its own person. */
export class ComputerDesk implements IComputerDesk
{
  /** `keptLimitBytes` is the most that stays of one person, between their files and the conversation. */
  public constructor(
    private readonly line: IWorkLine,
    private readonly storage: IObjectStorage,
    private readonly keptLimitBytes: number,
  )
  {}

  public whose(token: string): Promise<WorkRequest | null>
  {
    return this.line.byToken(tokenHash(token));
  }

  public async start(request: WorkRequest): Promise<ComputerWork | null>
  {
    const places = placesOf(request);
    const [task, inputs, saved, thread] = await Promise.all([
      this.storage.get(places.task),
      this.names(places.inputs),
      this.names(places.saved),
      this.names(places.thread),
    ]);
    if (task === null) throw new Error(`The work ${request.id} has no task`);
    // Last, so that the time only counts once there is something to work with.
    if (!await this.line.start(request)) return null;
    return { task: Buffer.from(task.bytes).toString("utf8"), inputs, saved, thread };
  }

  public async isToGoOn(request: WorkRequest): Promise<boolean>
  {
    return await this.line.signOfLife(request) === "GO_ON";
  }

  public read(request: WorkRequest, folder: ComputerFolder, path: string): Promise<StoredObject | null>
  {
    return this.storage.get(`${placesOf(request)[folder]}${path}`);
  }

  public async write(
    request: WorkRequest,
    folder: ComputerFolder,
    path: string,
    file: StoredObject,
  ): Promise<boolean>
  {
    const places = placesOf(request);
    const key = `${places[folder]}${path}`;
    if ((folder === "saved" || folder === "thread") && !await this.isRoomFor(places, key, file.bytes.length))
    {
      return false;
    }
    await this.storage.put(key, file);
    return true;
  }

  public async remove(request: WorkRequest, folder: ComputerFolder, path: string): Promise<void>
  {
    await this.storage.delete([`${placesOf(request)[folder]}${path}`]);
  }

  public async end(request: WorkRequest, { outcome, text }: ComputerEnd): Promise<void>
  {
    const places = placesOf(request);
    const files = await Promise.all((await this.storage.list(places.outputs)).map(async ({ bytes, key }) => ({
      name: key.slice(places.outputs.length),
      contentType: await this.storage.contentType(key) ?? "application/octet-stream",
      bytes,
    })));
    const result: WorkResult = { text, files };
    // The result goes first: once the request has ended, any pod may give it back.
    await this.storage.put(places.result, {
      bytes: Buffer.from(JSON.stringify(result)),
      contentType: "application/json",
    });
    await this.line.end(request, outcome);
  }

  private async isRoomFor(places: WorkFilePlaces, key: string, bytes: number): Promise<boolean>
  {
    const kept = (await Promise.all([this.storage.list(places.saved), this.storage.list(places.thread)]))
      .flat();
    // The file that it takes the place of goes away.
    const others = kept.reduce((total, object) => object.key === key ? total : total + object.bytes, 0);
    return others + bytes <= this.keptLimitBytes;
  }

  private async names(prefix: string): Promise<readonly string[]>
  {
    return (await this.storage.list(prefix)).map(({ key }) => key.slice(prefix.length));
  }
}
