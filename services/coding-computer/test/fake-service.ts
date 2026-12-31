import { createServer, type Server } from "node:http";

/** The coding service as a computer sees it, with one work, its files in memory and a model that says what it is told. */
export class FakeService
{
  public readonly files = new Map<string, string>();
  public readonly types = new Map<string, string>();
  public readonly calls: string[] = [];
  /** The answers of the model, in order: each one is the events of a stream, or a refusal with its code. */
  public model: (readonly object[] | string)[] = [];
  public readonly modelBodies: string[] = [];
  public task = "Preencha a ficha";
  public goOn = true;
  /** How many of the next calls fail. */
  public failures = 0;
  public ends: unknown[] = [];
  public readonly noRoomFor = new Set<string>();
  private readonly servers: Server[] = [];

  public async listen(): Promise<string>
  {
    const server = createServer((request, response) =>
    {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => body += chunk);
      request.on("end", () =>
      {
        const [status, answer, type] = this.answer(
          request.method ?? "",
          decodeURIComponent(request.url ?? ""),
          body,
          request.headers["content-type"],
        );
        response.writeHead(status, { "content-type": type ?? "application/json" }).end(answer);
      });
    });
    return this.open(server);
  }

  /** Another address, that answers every connection. */
  public listenOpen(): Promise<string>
  {
    return this.open(createServer((_request, response) => response.end()));
  }

  public async close(): Promise<void>
  {
    for (const server of this.servers.splice(0))
    {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private async open(server: Server): Promise<string>
  {
    this.servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("There is no port");
    return `http://127.0.0.1:${String(address.port)}`;
  }

  private names(folder: string): readonly string[]
  {
    return [...this.files.keys()].filter((path) => path.startsWith(`${folder}/`))
      .map((path) => path.slice(folder.length + 1));
  }

  private answer(
    method: string,
    url: string,
    body: string,
    type: string | undefined,
  ): readonly [number, string, string?]
  {
    if (url === "/ready") return [200, ""];
    this.calls.push(`${method} ${url}`);
    if (this.failures > 0)
    {
      this.failures -= 1;
      return [503, ""];
    }
    if (url === "/v1/responses") return this.answerModel(body);
    if (url === "/computer/start")
    {
      const [inputs, saved, thread] = [this.names("inputs"), this.names("saved"), this.names("thread")];
      return [200, JSON.stringify({ task: this.task, inputs, saved, thread })];
    }
    if (url === "/computer/alive") return [200, JSON.stringify({ goOn: this.goOn })];
    if (url === "/computer/end")
    {
      this.ends.push(JSON.parse(body));
      return [204, ""];
    }
    const path = url.slice("/computer/files/".length);
    if (method === "PUT")
    {
      if (this.noRoomFor.has(path)) return [413, ""];
      this.files.set(path, body);
      this.types.set(path, type ?? "");
    }
    else if (method === "DELETE") this.files.delete(path);
    else return this.files.has(path) ? [200, this.files.get(path) ?? ""] : [404, ""];
    return [204, ""];
  }

  private answerModel(body: string): readonly [number, string, string?]
  {
    this.modelBodies.push(body);
    const next = this.model[0] ?? "NOTHING_LEFT";
    // A refusal stays, as the service's does: Codex asks again a few times.
    if (typeof next !== "string") this.model.shift();
    if (typeof next === "string") return [403, JSON.stringify({ error: { code: next, message: next } })];
    return [200, modelStream(next), "text/event-stream"];
  }
}

/** The stream with which a model answers one call. */
export function modelStream(items: readonly object[]): string
{
  const usage = {
    input_tokens: 1,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 1,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 2,
  };
  const events = [
    { type: "response.created", response: { id: "r" } },
    ...items.map((item, index) => ({ type: "response.output_item.done", output_index: index, item })),
    { type: "response.completed", response: { id: "r", usage } },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

export function says(text: string): object
{
  return { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text }] };
}

export function runs(command: string): object
{
  return {
    type: "function_call",
    id: "f",
    call_id: "c",
    name: "exec_command",
    arguments: JSON.stringify({ cmd: command }),
  };
}
