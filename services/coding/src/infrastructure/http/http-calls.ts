import type { IncomingMessage, ServerResponse } from "node:http";
import type { ZodError } from "zod";
import type { StoredObject } from "../../domain/repositories/work/i-object-storage.ts";

/** A call that is refused, with the status it is answered with. Its message goes to whoever called. */
export class CallRefused extends Error
{
  public constructor(public readonly status: number, message: string)
  {
    super(message);
  }
}

export function header(request: IncomingMessage, name: string): string | undefined
{
  const value = request.headers[name];
  return Array.isArray(value) ? undefined : value;
}

/** The access of a call: what comes after `Bearer `. */
export function bearer(request: IncomingMessage): string
{
  const match = /^Bearer (\S+)$/u.exec(header(request, "authorization") ?? "");
  if (match?.[1] === undefined) throw new CallRefused(401, "An access is required");
  return match[1];
}

export async function readBody(request: IncomingMessage, mostBytes: number): Promise<Buffer<ArrayBuffer>>
{
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request)
  {
    if (!Buffer.isBuffer(chunk)) throw new CallRefused(400, "The body is not made of bytes");
    size += chunk.length;
    if (size > mostBytes) throw new CallRefused(413, `The body is over ${String(mostBytes)} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The body as JSON; its shape is for whoever asked to check. */
export async function readJson(request: IncomingMessage, mostBytes: number): Promise<unknown>
{
  const body = await readBody(request, mostBytes);
  try
  {
    return JSON.parse(body.toString("utf8"));
  }
  catch
  {
    throw new CallRefused(400, "The body is not JSON");
  }
}

/** What is wrong with a value, by the name of each field, and never the value itself. */
export function problemsOf({ issues }: ZodError): string
{
  return issues.map(({ message, path }) => `${path.join(".")}: ${message}`).join("; ");
}

/** A part of the path, as it was before it was encoded. */
export function decoded(part: string): string
{
  try
  {
    return decodeURIComponent(part);
  }
  catch
  {
    throw new CallRefused(400, "The path is not valid");
  }
}

export function answerJson(response: ServerResponse, status: number, body: object): void
{
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export async function readFileBody(request: IncomingMessage, mostBytes: number): Promise<StoredObject>
{
  return {
    bytes: await readBody(request, mostBytes),
    contentType: header(request, "content-type") ?? "application/octet-stream",
  };
}

export function answerFile(response: ServerResponse, file: StoredObject | null): void
{
  if (file === null) throw new CallRefused(404, "There is no such file");
  response.writeHead(200, {
    "content-type": file.contentType,
    "content-length": file.bytes.length,
    // What a stranger's file says it is never makes a browser run it.
    "content-disposition": "attachment",
    "x-content-type-options": "nosniff",
  }).end(file.bytes);
}

/** Runs one call and answers what went wrong in it: a refusal as itself, and anything else as a 500 that says nothing. */
export function answered(
  response: ServerResponse,
  logError: (message: string, error: unknown) => void,
  call: Promise<void>,
): void
{
  call.catch((error: unknown) =>
  {
    if (!(error instanceof CallRefused)) logError("A call failed", error);
    if (response.headersSent)
    {
      response.destroy();
      return;
    }
    const refusal = error instanceof CallRefused ? error : new CallRefused(500, "The call failed");
    // What is left of a body that was not read would be taken as the next call.
    response.setHeader("connection", "close");
    answerJson(response, refusal.status, { error: refusal.message });
  });
}
