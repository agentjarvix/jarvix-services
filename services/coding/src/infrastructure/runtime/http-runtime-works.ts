import { readFile } from "node:fs/promises";
import { z } from "zod";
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

/** The Runtime, which holds the credential of the model, counts what it costs and stops at the limit of money. */
export class HttpRuntimeWorks implements IRuntimeWorks
{
  public constructor(private readonly settings: RuntimeWorksSettings)
  {}

  public async token(workId: string, limitSeconds: number): Promise<string | null>
  {
    const response = await this.post(`/works/${workId}/token`, { limitSeconds });
    if (response.status === 409)
    {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) return this.fail("the token of a work", response);
    return TokenAnswerSchema.parse(await response.json()).token;
  }

  public async giveResult(workId: string, outcome: WorkOutcome, result: WorkResult): Promise<boolean>
  {
    const response = await this.post(`/works/${workId}/result`, { outcome, ...result });
    if (response.status === 404 || response.status === 409)
    {
      await response.body?.cancel();
      return false;
    }
    if (!response.ok) return this.fail("the result of a work", response);
    await response.body?.cancel();
    return true;
  }

  /** Passes on a call to the model with the token of the work, which is all that the Runtime needs to know. */
  public callModel(token: string, body: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<Response>
  {
    return fetch(`${this.settings.url}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body,
      redirect: "error",
      signal,
    });
  }

  private async post(path: string, body: object): Promise<Response>
  {
    const key = (await readFile(this.settings.keyFile, "utf8")).trim();
    return fetch(`${this.settings.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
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
