import type { WorkScope } from "../entities/line/work-request.ts";

/** One name in a path: nothing that goes up or elsewhere, and nothing that is not seen. */
function isName(name: string): boolean
{
  return name !== "" && name !== "." && name !== ".." && Buffer.byteLength(name) <= 255
    && !/[/\\\p{Cc}\p{Cf}]/u.test(name);
}

/** A file's own name, with no folder. */
export function isFileName(name: string): boolean
{
  return isName(name);
}

/** The path of a file inside the computer, from its folder of work. */
export function isFilePath(path: string): boolean
{
  return Buffer.byteLength(path) <= 700 && path.split("/").every(isName);
}

/** Everything of one agent. It ends with a slash, as that of a person. */
export function agentPrefix({ agentId, platformId, tenantId }: WorkScope): string
{
  return `${[platformId, tenantId, agentId].map(encodeURIComponent).join("/")}/`;
}

/**
 * Everything of one person with one agent: the platform names a person within an agent, so the same id with another
 * agent may be somebody else, and an erasure is asked for one agent. It ends with a slash, so that nobody's begins with another
 * one's.
 */
export function personPrefix(scope: WorkScope, personId: string): string
{
  return `${agentPrefix(scope)}${encodeURIComponent(personId)}/`;
}

/** Where the files of a person and of each piece of work are. */
export interface WorkFilePlaces
{
  /** What was asked. */
  readonly task: string;
  readonly result: string;
  readonly inputs: string;
  readonly outputs: string;
  /** What stays in the person's computer from one piece of work to the next. */
  readonly saved: string;
  /** The conversation of the specialist, to go on with in the next piece of work. */
  readonly thread: string;
}

export function workFilePlaces(scope: WorkScope, personId: string, workId: string): WorkFilePlaces
{
  const person = personPrefix(scope, personId);
  const work = `${person}works/${workId}/`;
  return {
    task: `${work}task.txt`,
    result: `${work}result.json`,
    inputs: `${work}inputs/`,
    outputs: `${work}outputs/`,
    saved: `${person}saved/`,
    thread: `${person}thread/`,
  };
}
