import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ComputerEnd, ComputerFolder, ComputerWork } from "../../domain/entities/work/computer-work.ts";
import type { IDoor } from "../../domain/repositories/work/i-door.ts";
import { contentTypeOf } from "../../domain/services/content-type.ts";

export interface DoorSettings
{
  readonly url: string;
  /** An address that the network rule closes to a computer. */
  readonly closedUrl: string;
  readonly token: string;
}

const timeoutMs = 60_000;
const probeMs = 2_000;
const tries = 4;

const WorkSchema = z.object({
  task: z.string(),
  inputs: z.array(z.string()),
  saved: z.array(z.string()),
  thread: z.array(z.string()),
});
const AliveSchema = z.object({ goOn: z.boolean() });

/** Whether a connection opens. A refused one and one that nobody answers are both closed. */
function opens(url: string): Promise<boolean>
{
  const { hostname, port } = new URL(url);
  return new Promise((resolve) =>
  {
    const socket = connect({ host: hostname, port: Number(port === "" ? 80 : port), timeout: probeMs });
    const answer = (isOpen: boolean): void =>
    {
      socket.destroy();
      resolve(isOpen);
    };
    socket.on("connect", () => answer(true));
    socket.on("error", () => answer(false));
    socket.on("timeout", () => answer(false));
  });
}

export class HttpDoor implements IDoor
{
  public constructor(private readonly settings: DoorSettings, private readonly pauseMs = 1_000)
  {}

  public async isAlone(): Promise<boolean>
  {
    const [isServed, isOpen] = await Promise.all([
      fetch(`${this.settings.url}/ready`, { signal: AbortSignal.timeout(probeMs) })
        .then(({ ok }) => ok, () => false),
      opens(this.settings.closedUrl),
    ]);
    return isServed && !isOpen;
  }

  public async start(): Promise<ComputerWork>
  {
    // Once only: it is what starts to count the time, and a second one is refused.
    const response = await this.once("POST", "/computer/start");
    if (!response.ok) throw new Error(`The service answered ${String(response.status)} to the start`);
    return WorkSchema.parse(await response.json());
  }

  public async alive(): Promise<boolean>
  {
    const response = await this.once("POST", "/computer/alive");
    // The work is not this computer's any more.
    if (response.status === 401) return false;
    if (!response.ok) throw new Error(`The service answered ${String(response.status)} to a sign of life`);
    return AliveSchema.parse(await response.json()).goOn;
  }

  public async read(folder: ComputerFolder, path: string): Promise<Uint8Array>
  {
    return new Uint8Array(await (await this.call("GET", this.fileUrl(folder, path))).arrayBuffer());
  }

  public async write(
    folder: ComputerFolder,
    path: string,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<boolean>
  {
    const body = new Blob([bytes], { type: contentTypeOf(path) });
    return (await this.call("PUT", this.fileUrl(folder, path), body)).status !== 413;
  }

  public async remove(folder: ComputerFolder, path: string): Promise<void>
  {
    await this.call("DELETE", this.fileUrl(folder, path));
  }

  public async end(end: ComputerEnd): Promise<void>
  {
    await this.call("POST", "/computer/end", JSON.stringify(end));
  }

  private fileUrl(folder: ComputerFolder, path: string): string
  {
    return `/computer/files/${folder}/${path.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** A call that may be made again, when the service fails or can't be reached. A 413 is an answer too. */
  private async call(method: string, path: string, body?: BodyInit): Promise<Response>
  {
    for (let attempt = 1;; attempt++)
    {
      let failure: string;
      try
      {
        const response = await this.once(method, path, body);
        if (response.ok || response.status === 413) return response;
        failure = `The service answered ${String(response.status)} to ${method} ${path}`;
        if (response.status < 500) attempt = tries;
        await response.body?.cancel();
      }
      catch (error)
      {
        failure = `The service could not be reached: ${String(error)}`;
      }
      if (attempt >= tries) throw new Error(failure);
      await sleep(this.pauseMs * attempt);
    }
  }

  private once(method: string, path: string, body?: BodyInit): Promise<Response>
  {
    return fetch(`${this.settings.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.settings.token}` },
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
}
