import type { WorkRequest, WorkRequestState, WorkScope } from "../../domain/entities/line/work-request.ts";
import type { WorkOutcome, WorkResult } from "../../domain/entities/work/work-result.ts";
import type { WorkUsage, WorkUsageQuery } from "../../domain/repositories/line/i-work-line.ts";
import type { StoredObject } from "../../domain/repositories/work/i-object-storage.ts";

/** A piece of work as its platform gives it. */
export interface WorkToGive
{
  readonly scope: WorkScope;
  readonly id: string;
  readonly personId: string;
  /** In words, for the specialist. */
  readonly task: string;
  /** The settings of this service hold where the platform says no other. */
  readonly tenantMost?: number;
  readonly timeLimitSeconds?: number;
}

/** What a platform asks of this service. */
export interface IWorks
{
  /** Keeps a file for a piece of work, before it is given. */
  putInput(
    scope: WorkScope,
    personId: string,
    workId: string,
    name: string,
    file: StoredObject,
  ): Promise<void>;
  /** Puts the work in the line. Giving it again changes nothing. */
  give(work: WorkToGive): Promise<WorkRequestState>;
  /** A file that the work made; null when there is none, or it expired. */
  output(scope: WorkScope, workId: string, name: string): Promise<StoredObject | null>;
  /** Comes back only when nothing of them is left. It may be asked for again. */
  erasePeople(scope: WorkScope, personIds: readonly string[]): Promise<void>;
  /** As for people, of everybody that the agent has, and its machine time goes too. */
  eraseAgent(scope: WorkScope): Promise<void>;
  usage(query: WorkUsageQuery): Promise<readonly WorkUsage[]>;
}

/** What a computer finds when it starts. */
export interface ComputerWork
{
  readonly task: string;
  readonly inputs: readonly string[];
  /** The files that the person's computer already had. */
  readonly saved: readonly string[];
  /** The files of the conversation of the specialist, to go on with. */
  readonly thread: readonly string[];
}

/** The files of a computer: what came with the work, what it gives back, what stays, and the specialist's conversation. */
export type ComputerFolder = "inputs" | "outputs" | "saved" | "thread";

/** What a computer says when its work ends. */
export interface ComputerEnd
{
  readonly outcome: WorkOutcome;
  readonly text: string;
}

/** What a computer asks of this service. Each call is of the request that its token names. */
export interface IComputerDesk
{
  /** Null for a token of no running work. */
  whose(token: string): Promise<WorkRequest | null>;
  /** The time of the work counts from here. Null when it had already started, or has no place any more. */
  start(request: WorkRequest): Promise<ComputerWork | null>;
  /** True to go on, and false to stop and give back what it managed to do. */
  isToGoOn(request: WorkRequest): Promise<boolean>;
  read(request: WorkRequest, folder: ComputerFolder, path: string): Promise<StoredObject | null>;
  /** False when what stays for the person would be more than a computer can hold. */
  write(request: WorkRequest, folder: ComputerFolder, path: string, file: StoredObject): Promise<boolean>;
  remove(request: WorkRequest, folder: ComputerFolder, path: string): Promise<void>;
  end(request: WorkRequest, end: ComputerEnd): Promise<void>;
}

/** Passes on a call to the model, with the token of the work that it is for. */
export type ModelCall = (
  token: string,
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) => Promise<Response>;

export type { WorkResult };
