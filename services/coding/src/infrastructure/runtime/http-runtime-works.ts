import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { WorkRequestReference } from "../../domain/entities/line/work-request.ts";
import type { WorkOutcome, WorkResult } from "../../domain/entities/work/work-result.ts";
import type { IRuntimeWorks } from "../../domain/repositories/work/i-runtime-works.ts";

export interface RuntimeWorksSettings
{
  /** The address of the Runtime's door for this service, up to and including `/internal/v1/coding`. */
  readonly url: string;
  /** The key of this service, read at each call so that it may be changed without a restart. */
  readonly keyFile: string;
}

const timeoutMs = 30_000;

const TokenAnswerSchema = z.object({ token: z.string().min(1) });

/** Gives each part only when it is asked for. The source is left open when nobody wants the rest. */
function streamOf(source: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array>
{
  const parts = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    pull: async (controller) =>
    {
      const part = await parts.next();
      if (part.done === true) controller.close();
      else controller.enqueue(part.value);
    },
  });
}

/** The Runtime, which holds the credential of the model, counts what it costs and stops at the limit of money. */
export class HttpRuntimeWorks implements IRuntimeWorks
{
  public constructor(private readonly settings: RuntimeWorksSettings)
  {}

  public async token(work: WorkRequestReference, limitSeconds: number): Promise<string | null>
  {
    const response = await this.post(work, "token", { limitSeconds });
    if (response.status === 409)
    {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) return this.fail("the token of a work", response);
    return TokenAnswerSchema.parse(await response.json()).token;
  }

  public async giveResult(
    work: WorkRequestReference,
    outcome: WorkOutcome,
    result: WorkResult,
  ): Promise<boolean>
  {
    const response = await this.post(work, "result", { outcome, ...result });
    if (response.status === 404 || response.status === 409)
    {
      await response.body?.cancel();
      return false;
    }
    if (!response.ok) return this.fail("the result of a work", response);
    await response.body?.cancel();
    return true;
  }

  /** Passes on a call to the model, as it comes. The token alone opens nothing: the Runtime asks for this service's key too. */
  public async callModel(
    token: string,
    body: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
  ): Promise<Response>
  {
    // `duplex` lets the body go as it comes; the type of the platform does not know it yet.
    const call = {
      method: "POST",
      headers: {
        authorization: await this.access(),
        "x-jarvix-work-token": token,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: streamOf(body),
      duplex: "half",
      redirect: "error",
      signal,
    } as const;
    return fetch(`${this.settings.url}/responses`, call);
  }

  private async access(): Promise<string>
  {
    return `Bearer ${(await readFile(this.settings.keyFile, "utf8")).trim()}`;
  }

  /** Names whose work it is, encoded as the Runtime does: for any other platform, tenant or agent it knows no such work. */
  private async post(
    { id, scope }: WorkRequestReference,
    what: "result" | "token",
    body: object,
  ): Promise<Response>
  {
    return fetch(`${this.settings.url}/works/${id}/${what}`, {
      method: "POST",
      headers: {
        authorization: await this.access(),
        "x-jarvix-platform": encodeURIComponent(scope.platformId),
        "x-jarvix-tenant": encodeURIComponent(scope.tenantId),
        "x-jarvix-agent": encodeURIComponent(scope.agentId),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async fail(what: string, response: Response): Promise<never>
  {
    await response.body?.cancel();
    throw new Error(`The Runtime answered ${String(response.status)} to ${what}`);
  }
}
