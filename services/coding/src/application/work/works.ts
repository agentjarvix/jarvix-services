import type { WorkRequestState, WorkScope } from "../../domain/entities/line/work-request.ts";
import type { IWorkLine, WorkUsage, WorkUsageQuery } from "../../domain/repositories/line/i-work-line.ts";
import type { IComputers } from "../../domain/repositories/work/i-computers.ts";
import type { IObjectStorage, StoredObject } from "../../domain/repositories/work/i-object-storage.ts";
import { agentPrefix, personPrefix, workFilePlaces } from "../../domain/services/work-files.ts";
import type { LineSettings } from "../line/line-settings.ts";
import type { IWorks, WorkToGive } from "./work-contract.ts";

export interface WorksDependencies
{
  readonly line: IWorkLine;
  readonly storage: IObjectStorage;
  readonly computers: IComputers;
  readonly settings: LineSettings;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

/** How many times to ask whether a computer is gone, a second apart. */
const goneTries = 20;

/** What the platforms ask for: give work, bring and take its files, erase people and read the machine time. */
export class Works implements IWorks
{
  public constructor(private readonly dependencies: WorksDependencies)
  {}

  public async putInput(
    scope: WorkScope,
    personId: string,
    workId: string,
    name: string,
    file: StoredObject,
  ): Promise<void>
  {
    await this.dependencies.storage.put(`${workFilePlaces(scope, personId, workId).inputs}${name}`, file);
  }

  public async give(
    { id, personId, scope, task, tenantMost, timeLimitSeconds }: WorkToGive,
  ): Promise<WorkRequestState>
  {
    const { line, settings, storage } = this.dependencies;
    const given = await line.read({ scope, id });
    if (given !== null) return given.state;
    // The task goes first: a computer may take the request as soon as it is in the line.
    await storage.put(workFilePlaces(scope, personId, id).task, {
      bytes: Buffer.from(task),
      contentType: "text/plain; charset=utf-8",
    });
    const added = await line.add({
      scope,
      id,
      personId,
      limits: {
        tenantMost: tenantMost ?? settings.tenantMost,
        timeLimitSeconds: timeLimitSeconds ?? settings.timeLimitSeconds,
      },
      longestWaitSeconds: settings.longestWaitSeconds,
    });
    return added.state;
  }

  public async output(scope: WorkScope, workId: string, name: string): Promise<StoredObject | null>
  {
    const request = await this.dependencies.line.read({ scope, id: workId });
    if (request?.personId === undefined || request.personId === null) return null;
    return this.dependencies.storage.get(`${workFilePlaces(scope, request.personId, workId).outputs}${name}`);
  }

  public async erasePeople(scope: WorkScope, personIds: readonly string[]): Promise<void>
  {
    const { line, storage } = this.dependencies;
    for (const personId of personIds)
    {
      // In this order: a computer that still runs could write again, and without the person in its request a
      // repeated call would not find what is left to do.
      for (const workId of await line.endPerson(scope, personId)) await this.untilGone(workId);
      const files = await storage.list(personPrefix(scope, personId));
      await storage.delete(files.map(({ key }) => key));
      await line.forgetPerson(scope, personId);
    }
  }

  public async eraseAgent(scope: WorkScope): Promise<void>
  {
    const { line, storage } = this.dependencies;
    // In the order of a person's, and all the computers at once: whoever asks waits for the slowest one only.
    const ended = await line.endAgent(scope);
    await Promise.all(ended.map((workId) => this.untilGone(workId)));
    const files = await storage.list(agentPrefix(scope));
    await storage.delete(files.map(({ key }) => key));
    if (!await line.forgetAgent(scope)) throw new Error("The agent was given work while it was being erased");
  }

  public usage(query: WorkUsageQuery): Promise<readonly WorkUsage[]>
  {
    return this.dependencies.line.usage(query);
  }

  private async untilGone(workId: string): Promise<void>
  {
    const { computers, sleep } = this.dependencies;
    for (let tries = 0; tries < goneTries; tries++)
    {
      if (await computers.remove(workId)) return;
      await sleep(1000);
    }
    throw new Error(`The computer of the work ${workId} is still ending`);
  }
}
