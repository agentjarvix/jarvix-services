import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "vitest";
import { z } from "zod";
import { modelStream, runs, says } from "../../coding-computer/test/fake-service.ts";
import { serveLine } from "../src/application/line/serve-line.ts";
import { ComputerDesk } from "../src/application/work/computer-desk.ts";
import { beginWork, type RunWorkDependencies, serveSettling } from "../src/application/work/run-work.ts";
import { Works } from "../src/application/work/works.ts";
import type { ComputerToStart, IComputers } from "../src/domain/repositories/work/i-computers.ts";
import { computerDoor } from "../src/infrastructure/http/computer-door.ts";
import { workDoor } from "../src/infrastructure/http/work-door.ts";
import { HttpRuntimeWorks } from "../src/infrastructure/runtime/http-runtime-works.ts";
import { MemoryLine, MemoryStorage, scope } from "./fakes.ts";

// The service and the computer together, with the real program of the computer and the real Codex. Only the Runtime, with
// its model, and what keeps things are the test's: no account, no call to anybody and no container.

const computerProgram = fileURLToPath(new URL("../../coding-computer", import.meta.url));

/** Each computer is a process of this machine, with no more of its environment than a pod has. */
class ProcessComputers implements IComputers
{
  public readonly started: ComputerToStart[] = [];
  public output = "";
  private readonly running = new Map<string, ChildProcess>();

  public constructor(
    private readonly folder: string,
    private readonly doorUrl: () => string,
    private readonly closedUrl: string,
  )
  {}

  public async start(computer: ComputerToStart): Promise<void>
  {
    this.started.push(computer);
    const root = await mkdtemp(path.join(this.folder, "computer-"));
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", root], {
      cwd: computerProgram,
      // Its own group, so that Codex and what it runs end with it.
      detached: true,
      env: {
        PATH: process.env["PATH"],
        CODING_DOOR_URL: this.doorUrl(),
        CODING_CLOSED_URL: this.closedUrl,
        CODING_WORK_TOKEN: computer.token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr])
    {
      stream.on("data", (chunk: Buffer) => this.output += chunk.toString());
    }
    this.running.set(computer.workId, child);
  }

  public remove(workId: string): Promise<boolean>
  {
    const child = this.running.get(workId);
    if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null)
    {
      return Promise.resolve(true);
    }
    try
    {
      process.kill(-child.pid, "SIGKILL");
    }
    catch
    {
      // It is ending by itself, and is seen to have ended the next time.
    }
    return Promise.resolve(false);
  }

  public async close(): Promise<void>
  {
    for (const workId of this.running.keys())
    {
      while (!await this.remove(workId)) await sleep(20);
    }
  }
}

const ResultSchema = z.strictObject({
  outcome: z.string(),
  text: z.string(),
  files: z.array(z.strictObject({ name: z.string(), contentType: z.string(), bytes: z.int() })),
});
type Result = z.infer<typeof ResultSchema>;

/** One answer of the model: what it says and runs, the code of a refusal, or `NEVER` for none at all. */
type ModelAnswer = readonly object[] | string;

/** The Runtime as the service sees it. */
class FakeRuntime
{
  public model: ModelAnswer[] = [];
  public readonly modelBodies: string[] = [];
  public readonly results = new Map<string, Result>();
  public readonly refused: string[] = [];
  private readonly tokens = new Set<string>();

  public readonly server = createServer((request, response) =>
  {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => body += chunk);
    request.on("end", () =>
    {
      const url = request.url ?? "";
      const token = String(request.headers["x-jarvix-work-token"]);
      if (
        request.headers.authorization !== "Bearer service-key"
        || (url === "/responses" && !this.tokens.has(token))
      )
      {
        this.refused.push(url);
        response.writeHead(403).end("{}");
        return;
      }
      const isNamed = request.headers["x-jarvix-platform"] === encodeURIComponent(scope.platformId)
        && request.headers["x-jarvix-tenant"] === encodeURIComponent(scope.tenantId)
        && request.headers["x-jarvix-agent"] === encodeURIComponent(scope.agentId);
      if (url !== "/responses" && !isNamed)
      {
        this.refused.push(url);
        response.writeHead(404).end(JSON.stringify({ code: "unknown_work" }));
        return;
      }
      const [, workId = "", what] = /^\/works\/([^/]+)\/(token|result)$/u.exec(url) ?? [];
      if (what === "token")
      {
        const given = `token of ${workId}`.replaceAll(" ", "-");
        this.tokens.add(given);
        response.writeHead(200).end(JSON.stringify({ token: given, expiresAt: new Date().toISOString() }));
        return;
      }
      if (what === "result")
      {
        this.results.set(workId, ResultSchema.parse(JSON.parse(body)));
        response.writeHead(204).end();
        return;
      }
      this.modelBodies.push(body);
      const next = this.model[0] ?? "NOTHING_LEFT";
      if (next === "NEVER") return;
      if (typeof next === "string")
      {
        response.writeHead(403).end(JSON.stringify({ code: next }));
        return;
      }
      this.model.shift();
      response.writeHead(200, { "content-type": "text/event-stream" }).end(modelStream(next));
    });
  });
}

interface Service
{
  readonly runtime: FakeRuntime;
  readonly storage: MemoryStorage;
  readonly computers: ProcessComputers;
  readonly errors: readonly string[];
  readonly ask: (method: string, address: string, body?: BodyInit) => Promise<Response>;
  /** Gives a work, with its files, and returns its id. */
  readonly give: (task: string, files?: Readonly<Record<string, string>>) => Promise<string>;
  readonly result: (workId: string) => Promise<Result>;
}

async function until<Value>(what: string, find: () => Value | undefined): Promise<Value>
{
  for (const end = Date.now() + 45_000; Date.now() < end;)
  {
    const found = find();
    if (found !== undefined) return found;
    await sleep(50);
  }
  throw new Error(`It took too long: ${what}`);
}

/** The whole service, on ports of its own. */
async function serve(onTestFinished: TestContext["onTestFinished"]): Promise<Service>
{
  const folder = await mkdtemp(path.join(process.env["TMPDIR"] ?? computerProgram, "coding-whole-"));
  await writeFile(path.join(folder, "key"), "service-key\n");
  const servers: Server[] = [];
  const open = async (server: Server): Promise<string> =>
  {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("There is no port");
    return `http://127.0.0.1:${String(address.port)}`;
  };
  const errors: string[] = [];
  const logError = (message: string, error: unknown): void =>
  {
    errors.push(`${message}: ${String(error)}`);
  };
  const runtime = new FakeRuntime();
  const works = new HttpRuntimeWorks({ url: await open(runtime.server), keyFile: path.join(folder, "key") });
  const line = new MemoryLine();
  const storage = new MemoryStorage();
  let doorUrl = "";
  // Nothing listens there, as behind the network rule.
  const computers = new ProcessComputers(folder, () => doorUrl, "http://127.0.0.1:1");
  const running: RunWorkDependencies = {
    line,
    storage,
    computers,
    runtime: works,
    sleep: async (milliseconds) =>
    {
      await sleep(milliseconds);
    },
    logError,
  };
  doorUrl = await open(computerDoor({
    desk: new ComputerDesk(line, storage, 10_000_000),
    callModel: (token, body, signal) => works.callModel(token, body, signal),
    fileLimitBytes: 1_000_000,
    logError,
  }));
  const platforms = await open(workDoor({
    verify: (access) => Promise.resolve(access),
    trustedClients: new Set(["runtime"]),
    works: new Works({
      ...running,
      settings: { places: 1, tenantMost: 1, longestWaitSeconds: 60, timeLimitSeconds: 600 },
    }),
    fileLimitBytes: 1_000_000,
    logError,
  }));
  const stop = new AbortController();
  const pause = (_milliseconds: number, signal: AbortSignal): Promise<void> =>
    sleep(50, undefined, { signal }).catch(() => undefined);
  const serving = Promise.all([
    serveLine({
      line,
      bell: { wait: pause },
      places: 1,
      begin: (request) => void beginWork(running, request),
      logError,
    }, stop.signal),
    serveSettling(running, pause, stop.signal),
  ]);
  onTestFinished(async () =>
  {
    stop.abort();
    await serving;
    await computers.close();
    for (const server of servers)
    {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(folder, { recursive: true, maxRetries: 5, retryDelay: 200 });
  });
  const ask = (method: string, address: string, body?: BodyInit): Promise<Response> =>
    fetch(`${platforms}${address}`, {
      method,
      headers: {
        authorization: "Bearer runtime",
        "x-jarvix-platform": "app",
        "x-jarvix-tenant": "tenant",
        "x-jarvix-agent": "helper",
        "x-jarvix-person": "ana",
      },
      ...(body === undefined ? {} : { body }),
    });
  const accepted = async (answer: Promise<Response>): Promise<void> =>
  {
    const { ok, status } = await answer;
    if (!ok) throw new Error(`The service answered ${String(status)}`);
  };
  return {
    runtime,
    storage,
    computers,
    errors,
    ask,
    give: async (task, files = {}) =>
    {
      const workId = randomUUID();
      for (const [name, text] of Object.entries(files))
      {
        const type = "text/csv";
        await accepted(
          ask("PUT", `/works/${workId}/files/${encodeURIComponent(name)}`, new Blob([text], { type })),
        );
      }
      await accepted(ask("POST", `/works/${workId}`, JSON.stringify({ personId: "ana", task })));
      return workId;
    },
    result: (workId) => until("the result", () => runtime.results.get(workId)),
  };
}

describe.concurrent("a piece of work, from the platform to its result", () =>
{
  it("gives the file back, and the next one finds the files and the conversation", async (context) =>
  {
    const { expect, onTestFinished } = context;
    const { ask, computers, errors, give, result, runtime, storage } = await serve(onTestFinished);
    runtime.model = [
      [runs("sort 'inputs/preços de março.csv' > 'outputs/em ordem.csv'; echo rascunho > notas.txt")],
      [says("Pus a tabela em ordem.")],
    ];
    const first = await give("Ponha em ordem", { "preços de março.csv": "b\na\n" });
    expect(await result(first)).toEqual({
      outcome: "DONE",
      text: "Pus a tabela em ordem.",
      files: [{ name: "em ordem.csv", contentType: "text/csv; charset=utf-8", bytes: 4 }],
    });
    const file = await ask("GET", `/works/${first}/files/${encodeURIComponent("em ordem.csv")}`);
    expect([file.status, file.headers.get("content-type"), await file.text()]).toEqual([
      200,
      "text/csv; charset=utf-8",
      "a\nb\n",
    ]);

    // Another computer, with nothing of the first one but what the service kept.
    runtime.model = [[runs("cat 'earlier/em ordem.csv' notas.txt > outputs/junto.txt")], [says("Juntei.")]];
    const second = await give("Junte com as notas");
    expect(await result(second)).toMatchObject({ outcome: "DONE", files: [{ name: "junto.txt" }] });
    expect(await (await ask("GET", `/works/${second}/files/junto.txt`)).text()).toBe("a\nb\nrascunho\n");
    expect(runtime.modelBodies.at(-1)).toContain("Pus a tabela em ordem.");
    expect(computers.started.map(({ workId }) => workId)).toEqual([first, second]);
    expect(runtime.refused).toEqual([]);
    expect(errors).toEqual([]);

    expect((await ask("POST", "/erase-person", JSON.stringify({ personIds: ["ana"] }))).status).toBe(204);
    expect([...storage.objects.keys()]).toEqual([]);
  });

  it("stops at the limit of money, with what it had made", async ({ expect, onTestFinished }) =>
  {
    const { ask, give, result, runtime } = await serve(onTestFinished);
    runtime.model = [
      [says("Fiz a primeira parte."), runs("printf metade > outputs/parte.txt")],
      "WORK_LIMIT_REACHED",
    ];
    const work = await give("Faça tudo");
    expect(await result(work)).toMatchObject({
      outcome: "MONEY_LIMIT",
      text: "Fiz a primeira parte.",
      files: [{ name: "parte.txt" }],
    });
    expect(await (await ask("GET", `/works/${work}/files/parte.txt`)).text()).toBe("metade");
  });

  it("tells the platform when the account is busy after the first answer", async ({ expect, onTestFinished }) =>
  {
    const { give, result, runtime } = await serve(onTestFinished);
    runtime.model = [[says("Vou começar."), runs("true")], "ACCOUNT_BUSY"];
    expect(await result(await give("Faça tudo"))).toEqual({
      outcome: "ACCOUNT_BUSY",
      text: "Vou começar.",
      files: [],
    });
  });

  it("says that it failed, and keeps the reason out of the computer's log", async ({ expect, onTestFinished }) =>
  {
    const { computers, give, result, runtime } = await serve(onTestFinished);
    runtime.model = ["SOMETHING_ELSE"];
    expect(await result(await give("Faça tudo"))).toEqual({ outcome: "FAILED", text: "", files: [] });
    expect(computers.output).toContain("The specialist failed\n");
  });

  it("leaves nothing of a person who is erased while their computer works", async ({ expect, onTestFinished }) =>
  {
    const { ask, computers, errors, give, runtime, storage } = await serve(onTestFinished);
    runtime.model = [[runs("printf metade > outputs/parte.txt")], "NEVER"];
    const work = await give("Faça tudo", { "dados.csv": "a\n" });
    await until("the second call to the model", () => runtime.modelBodies[1]);
    expect(await computers.remove(randomUUID())).toBe(true);
    expect((await ask("POST", "/erase-person", JSON.stringify({ personIds: ["ana"] }))).status).toBe(204);
    expect(await computers.remove(work)).toBe(true);
    expect([...storage.objects.keys()]).toEqual([]);
    expect(errors).toEqual([]);
  });
});
