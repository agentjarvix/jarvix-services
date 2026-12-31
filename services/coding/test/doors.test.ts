import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { ComputerDesk } from "../src/application/work/computer-desk.ts";
import { Works } from "../src/application/work/works.ts";
import type { WorkRequest } from "../src/domain/entities/line/work-request.ts";
import { tokenHash } from "../src/domain/services/token-hash.ts";
import { computerDoor } from "../src/infrastructure/http/computer-door.ts";
import { workDoor } from "../src/infrastructure/http/work-door.ts";
import { HttpRuntimeWorks } from "../src/infrastructure/runtime/http-runtime-works.ts";
import { FakeComputers, MemoryLine, MemoryStorage, runningWork, scope } from "./fakes.ts";

interface ModelAnswer
{
  readonly status: number;
  readonly type: string;
  readonly body: string;
}

interface AskedCall
{
  readonly access: string | undefined;
  readonly token: string | string[] | undefined;
  readonly body: string;
}

const NextSchema = z.object({ next: z.string() });

const servers: Server[] = [];
const errors: unknown[] = [];
let line: MemoryLine;
let storage: MemoryStorage;
let computers: FakeComputers;
let platforms: string;
let machines: string;
let folder: string;
/** What the Runtime answers to a call to the model, and what it was asked. */
let model: ModelAnswer;
let asked: AskedCall[];

async function addressOf(server: Server): Promise<string>
{
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("There is no port");
  return `http://127.0.0.1:${String(address.port)}`;
}

beforeEach(async () =>
{
  line = new MemoryLine();
  storage = new MemoryStorage();
  computers = new FakeComputers();
  model = { status: 200, type: "text/event-stream", body: "data: done\n\n" };
  asked = [];
  errors.length = 0;
  const logError = (_message: string, error: unknown): void =>
  {
    errors.push(error);
  };
  const runtime = await addressOf(createServer((request, response) =>
  {
    // A refusal may come before the whole body has.
    if (model.status === 418)
    {
      response.writeHead(403).end(JSON.stringify({ code: "WORK_LIMIT_REACHED" }));
      return;
    }
    let body = "";
    request.on("data", (chunk: Buffer) => body += chunk.toString());
    request.on("end", () =>
    {
      asked.push({
        access: request.headers.authorization,
        token: request.headers["x-jarvix-work-token"],
        body,
      });
      response.writeHead(model.status, { "content-type": model.type }).end(model.body);
    });
  }));
  folder = await mkdtemp(path.join(tmpdir(), "coding-doors-"));
  await writeFile(path.join(folder, "key"), "service-key\n");
  const runtimeWorks = new HttpRuntimeWorks({ url: runtime, keyFile: path.join(folder, "key") });
  platforms = await addressOf(workDoor({
    verify: (access) => Promise.resolve(access),
    trustedClients: new Set(["runtime"]),
    works: new Works({
      line,
      storage,
      computers,
      sleep: () => Promise.resolve(),
      settings: { places: 1, tenantMost: 2, longestWaitSeconds: 60, timeLimitSeconds: 3600 },
    }),
    fileLimitBytes: 10,
    logError,
  }));
  machines = await addressOf(computerDoor({
    desk: new ComputerDesk(line, storage, 12),
    callModel: (token, body, signal) => runtimeWorks.callModel(token, body, signal),
    fileLimitBytes: 10,
    logError,
  }));
});

afterEach(async () =>
{
  for (const server of servers.splice(0))
  {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await rm(folder, { recursive: true });
});

function ask(path: string, init: RequestInit = {}, headers: Record<string, string> = {}): Promise<Response>
{
  return fetch(`${platforms}${path}`, {
    ...init,
    headers: {
      authorization: "Bearer runtime",
      "x-jarvix-platform": "app",
      "x-jarvix-tenant": "tenant",
      "x-jarvix-agent": "helper",
      "x-jarvix-person": "ana",
      ...headers,
    },
  });
}

function call(token: string, method: string, path: string, body?: string): Promise<Response>
{
  return fetch(`${machines}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body }),
  });
}

/** A running work whose computer has the token. */
async function workOf(token: string, personId = "ana"): Promise<WorkRequest>
{
  const work = await runningWork(line, personId);
  await line.expectToken(work, tokenHash(token));
  await storage.put(`app/tenant/helper/${personId}/works/${work.id}/task.txt`, {
    bytes: Buffer.from("Preencha"),
    contentType: "text/plain",
  });
  return work;
}

it("takes a file and then the work, once, with the settings where the platform says nothing", async () =>
{
  const id = randomUUID();
  expect((await ask(`/works/${id}/files/ficha%20vazia.pdf`, { method: "PUT", body: "pdf" })).status).toBe(
    204,
  );
  const give = (task: string): Promise<Response> =>
    ask(`/works/${id}`, {
      method: "POST",
      body: JSON.stringify({ personId: "ana", task, timeLimitSeconds: 120 }),
    });
  expect(await (await give("Preencha")).json()).toEqual({ state: "WAITING" });
  expect(await (await give("Outra coisa")).json()).toEqual({ state: "WAITING" });
  expect(storage.text(`app/tenant/helper/ana/works/${id}/inputs/ficha vazia.pdf`)).toBe("pdf");
  expect(storage.text(`app/tenant/helper/ana/works/${id}/task.txt`)).toBe("Preencha");
  expect(line.requests.get(id)?.limits).toEqual({ tenantMost: 2, timeLimitSeconds: 120 });
});

it("refuses who may not call, a wrong name, a wrong body and a file that is too large", async () =>
{
  const file = `/works/${randomUUID()}/files`;
  expect((await fetch(`${platforms}/usage`)).status).toBe(401);
  expect((await ask("/usage", {}, { authorization: "Bearer stranger" })).status).toBe(403);
  expect((await ask(`${file}/${encodeURIComponent("../x")}`, { method: "PUT", body: "x" })).status).toBe(400);
  expect((await ask(`${file}/x`, { method: "PUT", body: "12345678901" })).status).toBe(413);
  expect((await ask("/works/1", { method: "POST", body: "{}" })).status).toBe(400);
  const body = await ask(`/works/${randomUUID()}`, { method: "POST", body: JSON.stringify({ task: "x" }) });
  expect(body.status).toBe(400);
  expect(await body.text()).toContain("personId");
  // The headers of before said the agent in the tenant's place, and nothing may be kept under the wrong one.
  const earlier = await fetch(`${platforms}${file}/x`, {
    method: "PUT",
    body: "x",
    headers: {
      authorization: "Bearer runtime",
      "x-jarvix-application": "app",
      "x-jarvix-tenant": "helper",
      "x-jarvix-person": "ana",
    },
  });
  expect(earlier.status).toBe(400);
  expect((await ask(`${file}/x`, { method: "PUT", body: "x" }, { "x-jarvix-agent": "" })).status).toBe(400);
  expect(storage.objects.size).toBe(0);
  expect(errors).toEqual([]);
});

it("gives the machine time of a platform by pages, without asking for a tenant or an agent", async () =>
{
  const item = {
    requestId: randomUUID(),
    tenantId: "t",
    agentId: "a",
    machineSeconds: 7,
    finishedAt: "2026-12-31T06:00:00.123456Z",
  };
  const period = "from=2026-12-31T00:00:00Z&to=2027-01-01T00:00:00Z";
  const usage = async (after = ""): Promise<Response> =>
    fetch(`${platforms}/usage?${period}${after}`, {
      headers: { authorization: "Bearer runtime", "x-jarvix-platform": "app" },
    });
  line.usageItems = [item];
  expect(await (await usage()).json()).toEqual({ items: [{ ...item, kind: "coding" }] });
  line.usageItems = Array.from({ length: 1000 }, () => item);
  const { next } = NextSchema.parse(await (await usage()).json());
  await usage(`&after=${next}`);
  expect(line.usageQueries.at(-1)).toMatchObject({
    platformId: "app",
    after: { finishedAt: item.finishedAt, requestId: item.requestId },
  });
  expect((await usage("&after=nothing")).status).toBe(400);
  expect((await ask("/usage?from=yesterday&to=today")).status).toBe(400);
});

it("serves a computer its work from the start to the end, and its token ends with it", async () =>
{
  const work = await workOf("one");
  await storage.put("app/tenant/helper/ana/saved/old/notes.txt", {
    bytes: Buffer.from("old"),
    contentType: "text/plain",
  });
  expect(await (await call("one", "POST", "/computer/start")).json())
    .toEqual({ task: "Preencha", inputs: [], saved: ["old/notes.txt"], thread: [] });
  expect((await call("one", "POST", "/computer/start")).status).toBe(409);
  expect(await (await call("one", "GET", "/computer/files/saved/old/notes.txt")).text()).toBe("old");
  expect((await call("one", "PUT", "/computer/files/outputs/ficha.pdf", "pdf")).status).toBe(204);
  expect((await call("one", "DELETE", "/computer/files/saved/old/notes.txt")).status).toBe(204);
  expect(await (await call("one", "POST", "/computer/alive")).json()).toEqual({ goOn: true });
  line.hasTime = false;
  expect(await (await call("one", "POST", "/computer/alive")).json()).toEqual({ goOn: false });
  const end = JSON.stringify({ outcome: "TIME_LIMIT", text: "Fiz metade" });
  expect((await call("one", "POST", "/computer/end", end)).status).toBe(204);
  expect(line.requests.get(work.id)).toMatchObject({ state: "DONE", outcome: "TIME_LIMIT" });
  expect(JSON.parse(storage.text(`app/tenant/helper/ana/works/${work.id}/result.json`) ?? "")).toMatchObject({
    text: "Fiz metade",
    files: [{ name: "ficha.pdf", bytes: 3 }],
  });
  expect(await (await ask(`/works/${work.id}/files/ficha.pdf`)).text()).toBe("pdf");
  expect((await call("one", "POST", "/computer/alive")).status).toBe(401);
});

it("never lets a computer out of its own person's files, nor change what came with the work", async () =>
{
  await workOf("one");
  await storage.put("app/tenant/helper/bia/saved/x", {
    bytes: Buffer.from("bia"),
    contentType: "text/plain",
  });
  for (const path of ["..%2F..%2Fbia%2Fsaved%2Fx", "%2E%2E/%2E%2E/bia/saved/x", "a//x", "a%5Cx"])
  {
    expect([400, 404]).toContain((await call("one", "GET", `/computer/files/saved/${path}`)).status);
  }
  expect((await call("one", "PUT", "/computer/files/inputs/x", "x")).status).toBe(405);
  expect((await call("one", "GET", "/computer/files/works/x")).status).toBe(404);
  expect((await call("two", "GET", "/computer/files/saved/x")).status).toBe(401);
});

it("passes a call to the model on with the token of the work, and says each limit as a 403", async () =>
{
  await workOf("one");
  const answer = await call("one", "POST", "/v1/responses", "{\"stream\":true}");
  expect([answer.headers.get("content-type"), await answer.text()]).toEqual([model.type, model.body]);
  expect(asked).toEqual([{ access: "Bearer service-key", token: "one", body: "{\"stream\":true}" }]);
  for (
    const [status, code] of [
      [403, "WORK_LIMIT_REACHED"],
      [429, "ACCOUNT_USED_UP"],
      [429, "ACCOUNT_BUSY"],
    ] as const
  )
  {
    model = { status, type: "application/json", body: JSON.stringify({ code }) };
    const refused = await call("one", "POST", "/v1/responses", "{}");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: { code, message: code } });
  }
  model = { status: 502, type: "text/html", body: "secret" };
  const failed = await call("one", "POST", "/v1/responses", "{}");
  expect([failed.status, await failed.text()]).toEqual([
    502,
    "{\"error\":\"The model could not be called\"}",
  ]);
  expect((await call("two", "POST", "/v1/responses", "{}")).status).toBe(401);
  expect(asked).toHaveLength(5);
});

it("says the limit even when the Runtime refuses before it has read a large call", async () =>
{
  await workOf("one");
  model = { ...model, status: 418 };
  for (let time = 0; time < 5; time++)
  {
    const refused = await call("one", "POST", "/v1/responses", "x".repeat(8 * 1024 * 1024));
    expect([refused.status, await refused.json()]).toEqual([
      403,
      { error: { code: "WORK_LIMIT_REACHED", message: "WORK_LIMIT_REACHED" } },
    ]);
  }
});

it("keeps no more of a person than the limit, between their files and the conversation", async () =>
{
  await workOf("one");
  await storage.put("app/tenant/helper/bia/saved/x", { bytes: Buffer.alloc(100), contentType: "text/plain" });
  const put = async (path: string, bytes: number): Promise<number> =>
    (await call("one", "PUT", `/computer/files/${path}`, "x".repeat(bytes))).status;
  expect(await put("saved/a", 8)).toBe(204);
  expect(await put("thread/t", 4)).toBe(204);
  expect(await put("saved/b", 1)).toBe(413);
  expect(await put("thread/t", 5)).toBe(413);
  expect(storage.text("app/tenant/helper/ana/thread/t")).toBe("xxxx");
  // The file that takes the place of another counts once, and what is given back does not count.
  expect(await put("saved/a", 7)).toBe(204);
  expect(await put("saved/b", 1)).toBe(204);
  expect(await put("outputs/big", 10)).toBe(204);
});

it("erases a person: the computer, the place and the files, and nobody else's", async () =>
{
  const work = await workOf("one");
  await workOf("two", "ana2");
  computers.ending = 2;
  const erase = (): Promise<Response> =>
    ask("/erase-person", { method: "POST", body: JSON.stringify({ personIds: ["ana"] }) });
  expect((await erase()).status).toBe(204);
  expect(computers.removed).toEqual([work.id, work.id, work.id]);
  expect(await storage.list("app/tenant/helper/ana/")).toEqual([]);
  expect(await storage.list("app/tenant/helper/ana2/")).toHaveLength(1);
  expect(line.requests.get(work.id)).toMatchObject({ personId: null, state: "DONE" });
  expect((await call("one", "POST", "/computer/alive")).status).toBe(401);
  expect((await call("two", "POST", "/computer/alive")).status).toBe(200);
  expect((await erase()).status).toBe(204);
  expect(await line.read({ scope, id: work.id })).toMatchObject({ personId: null });
});

it("keeps the same person of the same agent id apart in two tenants, and with two agents of one", async () =>
{
  const id = randomUUID();
  const others = [{ "x-jarvix-tenant": "another" }, { "x-jarvix-agent": "seller" }];
  for (const headers of [{}, ...others])
  {
    expect((await ask(`/works/${id}/files/x`, { method: "PUT", body: "x" }, headers)).status).toBe(204);
  }
  expect(
    (await ask("/erase-person", { method: "POST", body: JSON.stringify({ personIds: ["ana"] }) })).status,
  )
    .toBe(204);
  expect([...storage.objects.keys()]).toEqual([
    `app/another/helper/ana/works/${id}/inputs/x`,
    `app/tenant/seller/ana/works/${id}/inputs/x`,
  ]);
});

it("does not say that a person was erased while their computer is still there", async () =>
{
  const work = await workOf("one");
  computers.ending = 1000;
  const erased = await ask("/erase-person", { method: "POST", body: JSON.stringify({ personIds: ["ana"] }) });
  expect(erased.status).toBe(500);
  expect(line.requests.get(work.id)?.personId).toBe("ana");
  expect(errors).toHaveLength(1);
});

it("erases an agent: its computers, its line and the files of everybody, and nothing of another agent", async () =>
{
  const works = [await workOf("one"), await workOf("two", "bia")];
  const others = [{ ...scope, agentId: "helper2" }, { ...scope, tenantId: "another" }];
  for (const other of others)
  {
    await line.add({
      scope: other,
      id: randomUUID(),
      personId: "ana",
      limits: { tenantMost: 1, timeLimitSeconds: 600 },
      longestWaitSeconds: 60,
    });
    await storage.put(`app/${other.tenantId}/${other.agentId}/ana/saved/x`, {
      bytes: Buffer.from("x"),
      contentType: "text/plain",
    });
  }
  const erase = (): Promise<Response> => ask("/erase-agent", { method: "POST" });
  expect((await erase()).status).toBe(204);
  expect([...computers.removed].sort()).toEqual(works.map(({ id }) => id).sort());
  expect([...storage.objects.keys()]).toEqual([
    "app/tenant/helper2/ana/saved/x",
    "app/another/helper/ana/saved/x",
  ]);
  expect([...line.requests.values()].map((request) => [request.scope, request.state]))
    .toEqual(others.map((other) => [other, "WAITING"]));
  expect((await call("one", "POST", "/computer/alive")).status).toBe(401);
  // Again, it finds nothing and says the same.
  expect((await erase()).status).toBe(204);
  expect(computers.removed).toHaveLength(2);
  expect(line.requests.size).toBe(2);
});

it("erases no agent for who does not say which one, or may not call", async () =>
{
  await workOf("one");
  const erase = (headers: Record<string, string>): Promise<Response> =>
    ask("/erase-agent", { method: "POST" }, headers);
  expect((await erase({ "x-jarvix-agent": "" })).status).toBe(400);
  expect((await erase({ "x-jarvix-tenant": "" })).status).toBe(400);
  expect((await erase({ authorization: "Bearer stranger" })).status).toBe(403);
  expect(line.requests.size).toBe(1);
  expect(storage.objects.size).toBe(1);
});

it("does not say that an agent was erased while a computer is still there, or when it was given work meanwhile", async () =>
{
  const work = await workOf("one");
  computers.ending = 1000;
  const erase = async (): Promise<number> => (await ask("/erase-agent", { method: "POST" })).status;
  expect(await erase()).toBe(500);
  expect(line.requests.get(work.id)?.personId).toBe("ana");
  expect(storage.objects.size).toBe(1);
  computers.ending = 0;
  const list = storage.list.bind(storage);
  storage.list = async (prefix) =>
  {
    storage.list = list;
    await runningWork(line, "bia");
    return list(prefix);
  };
  expect(await erase()).toBe(500);
  expect([...line.requests.values()].map(({ personId }) => personId)).toEqual(["bia"]);
  expect(errors).toHaveLength(2);
  expect(await erase()).toBe(204);
  expect(line.requests.size).toBe(0);
});
