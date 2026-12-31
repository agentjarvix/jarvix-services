import { randomUUID } from "node:crypto";
import type {
  WorkRequest,
  WorkRequestReference,
  WorkScope,
} from "../src/domain/entities/line/work-request.ts";
import type { IWorkLine, WorkRequestToAdd } from "../src/domain/repositories/line/i-work-line.ts";
import type { ComputerToStart, IComputers } from "../src/domain/repositories/work/i-computers.ts";
import type { IObjectStorage, StoredObject } from "../src/domain/repositories/work/i-object-storage.ts";

export const scope = { platformId: "app", tenantId: "tenant", agentId: "helper" };

export class MemoryStorage implements IObjectStorage
{
  public readonly objects = new Map<string, StoredObject>();

  public put(key: string, object: StoredObject): Promise<void>
  {
    this.objects.set(key, object);
    return Promise.resolve();
  }

  public get(key: string): Promise<StoredObject | null>
  {
    return Promise.resolve(this.objects.get(key) ?? null);
  }

  public contentType(key: string): Promise<string | null>
  {
    return Promise.resolve(this.objects.get(key)?.contentType ?? null);
  }

  public list(prefix: string): ReturnType<IObjectStorage["list"]>
  {
    return Promise.resolve(
      [...this.objects].filter(([key]) => key.startsWith(prefix))
        .map(([key, { bytes }]) => ({ key, bytes: bytes.length })),
    );
  }

  public delete(keys: readonly string[]): Promise<void>
  {
    for (const key of keys) this.objects.delete(key);
    return Promise.resolve();
  }

  public text(key: string): string | undefined
  {
    const found = this.objects.get(key);
    return found === undefined ? undefined : Buffer.from(found.bytes).toString("utf8");
  }
}

export class FakeComputers implements IComputers
{
  public readonly started: ComputerToStart[] = [];
  public readonly removed: string[] = [];
  public failures = 0;
  /** How many times each one still answers that it is ending. */
  public ending = 0;

  public start(computer: ComputerToStart): Promise<void>
  {
    if (this.failures > 0)
    {
      this.failures -= 1;
      return Promise.reject(new Error("no Kubernetes"));
    }
    this.started.push(computer);
    return Promise.resolve();
  }

  public remove(workId: string): Promise<boolean>
  {
    this.removed.push(workId);
    if (this.ending === 0) return Promise.resolve(true);
    this.ending -= 1;
    return Promise.resolve(false);
  }
}

/** One place and one tenant, which is enough for what is around the line; the real one is tested on PostgreSQL. */
export class MemoryLine implements IWorkLine
{
  public readonly requests = new Map<string, WorkRequest>();
  public readonly tokens = new Map<string, string>();
  public readonly unsettled = new Set<string>();
  public readonly started = new Set<string>();
  public hasTime = true;
  public usageQueries: Parameters<IWorkLine["usage"]>[0][] = [];
  public usageItems: Awaited<ReturnType<IWorkLine["usage"]>> = [];

  public add({ id, limits, personId, scope: of }: WorkRequestToAdd): Promise<WorkRequest>
  {
    const added: WorkRequest = {
      scope: of,
      id,
      personId,
      limits,
      state: "WAITING",
      endReason: null,
      outcome: null,
      machineSeconds: null,
    };
    this.requests.set(id, added);
    return Promise.resolve(added);
  }

  public read({ id }: WorkRequestReference): Promise<WorkRequest | null>
  {
    return Promise.resolve(this.requests.get(id) ?? null);
  }

  public takePlace(): Promise<WorkRequest | null>
  {
    const next = [...this.requests.values()].find(({ state }) => state === "WAITING");
    return Promise.resolve(next === undefined ? null : this.change(next.id, { state: "RUNNING" }));
  }

  public start({ id }: WorkRequestReference): Promise<boolean>
  {
    if (this.started.has(id)) return Promise.resolve(false);
    this.started.add(id);
    return Promise.resolve(true);
  }

  public signOfLife(): ReturnType<IWorkLine["signOfLife"]>
  {
    return Promise.resolve(this.hasTime ? "GO_ON" : "STOP");
  }

  public expectToken({ id }: WorkRequestReference, tokenHash: string): Promise<boolean>
  {
    if (this.requests.get(id)?.state !== "RUNNING") return Promise.resolve(false);
    this.tokens.set(tokenHash, id);
    return Promise.resolve(true);
  }

  public byToken(tokenHash: string): Promise<WorkRequest | null>
  {
    const found = this.requests.get(this.tokens.get(tokenHash) ?? "");
    return Promise.resolve(found?.state === "RUNNING" ? found : null);
  }

  public end(
    { id }: WorkRequestReference,
    outcome: Parameters<IWorkLine["end"]>[1],
  ): Promise<WorkRequest | null>
  {
    if (this.requests.get(id)?.state !== "RUNNING") return this.read({ scope, id });
    this.unsettled.add(id);
    return Promise.resolve(this.change(id, { state: "DONE", endReason: "ENDED", outcome }));
  }

  public endOverdue(): ReturnType<IWorkLine["endOverdue"]>
  {
    return Promise.resolve([]);
  }

  public takeUnsettled(): ReturnType<IWorkLine["takeUnsettled"]>
  {
    return Promise.resolve(
      [...this.unsettled].flatMap((id) =>
      {
        const request = this.requests.get(id);
        return request === undefined ? [] : [request];
      }),
    );
  }

  public settled({ id }: WorkRequestReference): Promise<void>
  {
    this.unsettled.delete(id);
    return Promise.resolve();
  }

  public endPerson(_scope: typeof scope, personId: string): Promise<readonly string[]>
  {
    for (const request of this.requests.values())
    {
      if (request.personId !== personId || request.state === "DONE") continue;
      this.change(request.id, { state: "DONE", endReason: "ENDED", outcome: "FAILED" });
      this.unsettled.add(request.id);
    }
    return Promise.resolve(
      [...this.unsettled].filter((id) => this.requests.get(id)?.personId === personId),
    );
  }

  public forgetPerson(_scope: typeof scope, personId: string): Promise<void>
  {
    for (const request of this.requests.values())
    {
      if (request.personId !== personId) continue;
      this.unsettled.delete(request.id);
      this.change(request.id, { personId: null });
    }
    return Promise.resolve();
  }

  public endAgent(of: WorkScope): Promise<readonly string[]>
  {
    for (const { id, state } of this.ofAgent(of))
    {
      if (state === "DONE") continue;
      this.change(id, { state: "DONE", endReason: "ENDED", outcome: "FAILED" });
      this.unsettled.add(id);
    }
    return Promise.resolve(this.ofAgent(of).map(({ id }) => id).filter((id) => this.unsettled.has(id)));
  }

  public forgetAgent(of: WorkScope): Promise<boolean>
  {
    for (const { id, state } of this.ofAgent(of))
    {
      if (state !== "DONE") continue;
      this.unsettled.delete(id);
      this.requests.delete(id);
    }
    return Promise.resolve(this.ofAgent(of).length === 0);
  }

  public usage(query: Parameters<IWorkLine["usage"]>[0]): ReturnType<IWorkLine["usage"]>
  {
    this.usageQueries.push(query);
    return Promise.resolve(this.usageItems);
  }

  private ofAgent({ agentId, platformId, tenantId }: WorkScope): readonly WorkRequest[]
  {
    return [...this.requests.values()].filter(({ scope: of }) =>
      of.platformId === platformId && of.tenantId === tenantId && of.agentId === agentId
    );
  }

  private change(id: string, changes: Partial<WorkRequest>): WorkRequest
  {
    const request = this.requests.get(id);
    if (request === undefined) throw new Error("There is no such request");
    const changed = { ...request, ...changes };
    this.requests.set(id, changed);
    return changed;
  }
}

/** Puts one piece of work in the line and gives it its place. */
export async function runningWork(line: MemoryLine, personId = "ana"): Promise<WorkRequest>
{
  await line.add({
    scope,
    id: randomUUID(),
    personId,
    limits: { tenantMost: 1, timeLimitSeconds: 600 },
    longestWaitSeconds: 60,
  });
  const request = await line.takePlace();
  if (request === null) throw new Error("There was no place");
  return request;
}
