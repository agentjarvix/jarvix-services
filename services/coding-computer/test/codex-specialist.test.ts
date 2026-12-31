import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "vitest";
import { CodexSpecialist, threadIdOf } from "../src/infrastructure/codex/codex-specialist.ts";
import { DiskFolder } from "../src/infrastructure/files/disk-folder.ts";
import { FakeService, runs, says } from "./fake-service.ts";

// The real Codex, with a model that is only this test: no account and no call to anybody.

interface Place
{
  readonly service: FakeService;
  readonly root: string;
  readonly errors: readonly unknown[];
  /** The specialist of this computer, or of another one with the home that is named. */
  readonly specialist: (home?: string) => CodexSpecialist;
}

/** A computer of its own for each test, since they run at the same time. */
async function place(onTestFinished: TestContext["onTestFinished"]): Promise<Place>
{
  const service = new FakeService();
  const doorUrl = await service.listen();
  const root = await mkdtemp(path.join(process.env["TMPDIR"] ?? homedir(), "coding-codex-"));
  for (const folder of ["work", "home", "other", "scratch"]) await mkdir(path.join(root, folder));
  const errors: unknown[] = [];
  onTestFinished(async () =>
  {
    await service.close();
    await rm(root, { recursive: true, maxRetries: 5, retryDelay: 200 });
  });
  const specialist = (home = "home"): CodexSpecialist => new CodexSpecialist({
    doorUrl,
    token: "token",
    workFolder: path.join(root, "work"),
    homeFolder: path.join(root, home),
    scratchFolder: path.join(root, "scratch"),
    path: process.env["PATH"] ?? "",
    logError: (_message, error) => errors.push(error),
  });
  return { service, root, errors, specialist };
}

const never = new AbortController().signal;

describe.concurrent("Codex", () =>
{
  it("works on the files and says what it did, reaching only the service", async ({ expect, onTestFinished }) =>
  {
    const { root, service, specialist } = await place(onTestFinished);
    service.model = [[runs("printf filled > ficha.txt")], [says("Preenchi a ficha.")]];
    expect(await specialist().work("Preencha", false, never)).toEqual({
      outcome: "DONE",
      text: "Preenchi a ficha.",
    });
    expect(await readFile(path.join(root, "work/ficha.txt"), "utf8")).toBe("filled");
    expect(new Set(service.calls)).toEqual(new Set(["POST /v1/responses"]));
    expect(service.modelBodies[0]).toContain("Preencha");
  });

  for (
    const [code, outcome] of [
      ["WORK_LIMIT_REACHED", "MONEY_LIMIT"],
      ["ACCOUNT_USED_UP", "ACCOUNT_USED_UP"],
      ["ACCOUNT_BUSY", "ACCOUNT_BUSY"],
    ] as const
  )
  {
    it(`stops at ${code} with what it had said`, async ({ expect, onTestFinished }) =>
    {
      const { service, specialist } = await place(onTestFinished);
      service.model = [[says("Já li a planilha."), runs("true")], code];
      expect(await specialist().work("Compare", false, never)).toEqual({
        outcome,
        text: "Já li a planilha.",
      });
    });
  }

  it("stops at once when it is told to", async ({ expect, onTestFinished }) =>
  {
    const { service, specialist } = await place(onTestFinished);
    const stop = new AbortController();
    service.model = [[says("Comecei."), runs("sleep 50")]];
    const work = specialist().work("Espere", false, stop.signal);
    const since = Date.now();
    while (service.modelBodies.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    setTimeout(() => stop.abort(), 1_000);
    expect(await work).toMatchObject({ outcome: "TIME_LIMIT" });
    expect(Date.now() - since).toBeLessThan(20_000);
  });

  it("goes on with the conversation of another computer, from its file alone", async ({ expect, onTestFinished }) =>
  {
    const { root, service, specialist } = await place(onTestFinished);
    service.model = [[says("Usei a tabela de março.")]];
    await specialist().work("Some", false, never);
    const kept = new DiskFolder(path.join(root, "home/sessions"));
    const [file, ...others] = await kept.list();
    expect(others).toEqual([]);
    if (file === undefined) throw new Error("There is no conversation");
    expect(threadIdOf(file.path)).not.toBeNull();
    await new DiskFolder(path.join(root, "other/sessions")).write(file.path, await kept.read(file.path));
    service.model = [[says("De novo.")]];
    expect(await specialist("other").work("E abril?", true, never)).toEqual({
      outcome: "DONE",
      text: "De novo.",
    });
    expect(service.modelBodies.at(-1)).toContain("Usei a tabela de março.");
  });

  it("begins another conversation when the last one can't be gone on with", async ({ expect, onTestFinished }) =>
  {
    const { errors, root, service, specialist } = await place(onTestFinished);
    await new DiskFolder(path.join(root, "home/sessions")).write(
      "2026/12/31/rollout-2026-12-31T03-26-41-01a2cac7-7ee7-7823-8d8e-6c229d7acb30.jsonl",
      Buffer.from("broken\n"),
    );
    service.model = [[says("Feito.")]];
    expect(await specialist().work("Some", true, never)).toEqual({ outcome: "DONE", text: "Feito." });
    expect(errors).toHaveLength(1);
  });
});
