import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runComputer, type RunComputerDependencies } from "../src/application/work/run-computer.ts";
import type { ComputerEnd } from "../src/domain/entities/work/computer-work.ts";
import { HttpDoor } from "../src/infrastructure/door/http-door.ts";
import { DiskFolder } from "../src/infrastructure/files/disk-folder.ts";
import { FakeService } from "./fake-service.ts";

let service: FakeService;
let root: string;
let work: DiskFolder;
let threads: DiskFolder;
let url: string;
const errors: string[] = [];
const closedUrl = "http://127.0.0.1:1";

beforeEach(async () =>
{
  service = new FakeService();
  url = await service.listen();
  root = await mkdtemp(path.join(tmpdir(), "coding-computer-"));
  await mkdir(path.join(root, "work"));
  work = new DiskFolder(path.join(root, "work"));
  threads = new DiskFolder(path.join(root, "threads"));
  errors.length = 0;
});

afterEach(async () =>
{
  await service.close();
  await rm(root, { recursive: true });
});

function dependencies(does: (stop: AbortSignal) => Promise<ComputerEnd>): RunComputerDependencies
{
  return {
    door: new HttpDoor({ url, token: "token", closedUrl }, 1),
    specialist: { work: (_task, _hasThread, stop) => does(stop) },
    work,
    threads,
    fileLimitBytes: 20,
    sleep: (_milliseconds, signal) => sleep(5, undefined, { signal }).catch(() => undefined),
    logError: (message) => errors.push(message),
  };
}

const done: ComputerEnd = { outcome: "DONE", text: "Pronto" };

it("brings the files, gives back what was made and keeps only what changed", async () =>
{
  for (
    const [file, text] of [
      ["inputs/ficha.pdf", "empty"],
      ["saved/notes/same.txt", "same"],
      ["saved/changed.txt", "one"],
      ["saved/gone.txt", "gone"],
      ["thread/2026/a.jsonl", "old"],
    ] as const
  ) service.files.set(file, text);
  await runComputer(dependencies(async () =>
  {
    expect((await work.read("inputs/ficha.pdf")).toString()).toBe("empty");
    expect((await threads.read("2026/a.jsonl")).toString()).toBe("old");
    await work.write("outputs/ficha pronta.pdf", Buffer.from("filled"));
    await work.write("outputs/fotos/1.png", Buffer.from("png"));
    await work.write("changed.txt", Buffer.from("two!"));
    await work.write("node_modules/x.js", Buffer.from("x"));
    await rm(path.join(root, "work/gone.txt"));
    await symlink("/etc/hosts", path.join(root, "work/outputs/hosts"));
    await threads.write("2026/b.jsonl", Buffer.from("new"));
    return done;
  }));
  expect(service.ends).toEqual([done]);
  expect(Object.fromEntries(service.files)).toEqual({
    "inputs/ficha.pdf": "empty",
    "outputs/ficha pronta.pdf": "filled",
    "outputs/fotos - 1.png": "png",
    "saved/notes/same.txt": "same",
    "saved/changed.txt": "two!",
    "saved/earlier/ficha.pdf": "empty",
    "saved/earlier/ficha pronta.pdf": "filled",
    "saved/earlier/fotos/1.png": "png",
    "thread/2026/b.jsonl": "new",
  });
  expect(service.types.get("outputs/ficha pronta.pdf")).toBe("application/pdf");
  expect(service.calls).not.toContain("PUT /computer/files/saved/notes/same.txt");
  expect(errors).toEqual([]);
});

it("starts nothing while another address can be reached", async () =>
{
  const open = await service.listenOpen();
  const run = runComputer({
    ...dependencies(() => Promise.resolve(done)),
    door: new HttpDoor({ url, token: "token", closedUrl: open }, 1),
    sleep: () => Promise.resolve(),
  });
  await expect(run).rejects.toThrow("The network rule never held");
  expect(service.calls).toEqual([]);
});

it("stops when the service says so, and gives back what was done", async () =>
{
  const run = runComputer(dependencies(async (stop) =>
  {
    await work.write("outputs/half.txt", Buffer.from("half"));
    service.goOn = false;
    await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
    return { outcome: "TIME_LIMIT", text: "Metade" };
  }));
  expect(await run).toEqual({ outcome: "TIME_LIMIT", text: "Metade" });
  expect(service.files.get("outputs/half.txt")).toBe("half");
});

it("says which file is too large to give back, and goes on when the service fails for a while", async () =>
{
  await runComputer(dependencies(async () =>
  {
    await work.write("outputs/big.txt", Buffer.alloc(21));
    await work.write("outputs/ok.txt", Buffer.from("ok"));
    service.failures = 2;
    return done;
  }));
  expect(service.ends).toEqual([{ outcome: "DONE", text: "Pronto\n\n[Too large to give back: big.txt]" }]);
  expect(service.files.get("outputs/ok.txt")).toBe("ok");
});

it("keeps the rest when there is no room for a file, and says what could not be given back", async () =>
{
  service.noRoomFor.add("saved/a.txt").add("outputs/b.txt");
  await runComputer(dependencies(async () =>
  {
    for (const file of ["a.txt", "c.txt", "outputs/b.txt"]) await work.write(file, Buffer.from("x"));
    return done;
  }));
  expect([...service.files.keys()].sort()).toEqual(["saved/c.txt", "saved/earlier/b.txt"]);
  expect(service.ends).toEqual([{ outcome: "DONE", text: "Pronto\n\n[Too large to give back: b.txt]" }]);
  expect(errors).toEqual(["There was no room to keep a file"]);
});

it("gives the work back as failed when it breaks", async () =>
{
  await runComputer(dependencies(() => Promise.reject(new Error("broken"))));
  expect(service.ends).toEqual([{ outcome: "FAILED", text: "" }]);
  expect(errors).toContain("The work could not be done");
});
