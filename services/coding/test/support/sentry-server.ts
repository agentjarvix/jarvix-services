import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";

/** How a process ended, and what it said. */
export interface Ended
{
  readonly code: number | null;
  readonly output: string;
}

/** A Sentry that is only this test: it keeps each text that it receives. */
export class SentryServer
{
  public readonly received: string[] = [];
  private readonly server: Server = createServer((request, response) =>
  {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => body += chunk);
    request.on("end", () =>
    {
      this.received.push(body);
      response.writeHead(200).end("{}");
    });
  });

  /** Opens it, and gives the address that `SENTRY_DSN` takes. */
  public async open(): Promise<string>
  {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("There is no port");
    return `http://public@127.0.0.1:${String(address.port)}/1`;
  }

  public async close(): Promise<void>
  {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** Runs the real program of the service as its image does, with only this environment. */
export function runProgram(
  command: string,
  environment: NodeJS.ProcessEnv,
  stop?: AbortSignal,
): Promise<Ended>
{
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", command], {
    cwd: root,
    env: { PATH: process.env["PATH"], ...environment },
  });
  stop?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => output += chunk.toString());
  child.stderr.on("data", (chunk: Buffer) => output += chunk.toString());
  return new Promise((resolve, reject) =>
  {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}
