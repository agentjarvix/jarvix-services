import { expect, it } from "vitest";
import { beginWork, type RunWorkDependencies, settleWorks } from "../src/application/work/run-work.ts";
import type { WorkOutcome, WorkResult } from "../src/domain/entities/work/work-result.ts";
import { tokenHash } from "../src/domain/services/token-hash.ts";
import { FakeComputers, MemoryLine, MemoryStorage, runningWork } from "./fakes.ts";

interface Given
{
  readonly workId: string;
  readonly outcome: WorkOutcome;
  readonly result: WorkResult;
}

/** Everything that running a work needs, with what it was told. */
class Setting implements RunWorkDependencies
{
  public readonly line = new MemoryLine();
  public readonly storage = new MemoryStorage();
  public readonly computers = new FakeComputers();
  public readonly given: Given[] = [];
  public readonly limits: number[] = [];
  public readonly errors: unknown[] = [];
  public runtimeFailures = 0;
  public readonly runtime: RunWorkDependencies["runtime"];

  public constructor(token: string | null = "secret")
  {
    this.runtime = {
      token: (_work, limitSeconds) =>
      {
        this.limits.push(limitSeconds);
        return Promise.resolve(token);
      },
      giveResult: ({ id: workId }, outcome, result) =>
      {
        if (this.runtimeFailures > 0)
        {
          this.runtimeFailures -= 1;
          return Promise.reject(new Error("no Runtime"));
        }
        this.given.push({ workId, outcome, result });
        return Promise.resolve(true);
      },
    };
  }

  public readonly sleep = (): Promise<void> => Promise.resolve();

  public readonly logError = (_message: string, error: unknown): void =>
  {
    this.errors.push(error);
  };
}

it("starts the computer with the token of the work, and keeps only what knows it", async () =>
{
  const of = new Setting();
  const request = await runningWork(of.line);
  await beginWork(of, request);
  expect(of.limits).toEqual([900]);
  expect(of.computers.started).toEqual([{ workId: request.id, token: "secret", longestSeconds: 1200 }]);
  expect([...of.line.tokens]).toEqual([[tokenHash("secret"), request.id]]);
});

it("tries again when a computer does not start, and then ends the work", async () =>
{
  const of = new Setting();
  of.computers.failures = 2;
  await beginWork(of, await runningWork(of.line));
  expect(of.computers.started).toHaveLength(1);
  expect(of.errors).toHaveLength(2);

  const never = new Setting();
  never.computers.failures = 9;
  const request = await runningWork(never.line);
  await beginWork(never, request);
  expect(await never.line.read(request)).toMatchObject({ state: "DONE", outcome: "COULD_NOT_START" });
});

it("starts nothing for a work that the Runtime does not have open any more", async () =>
{
  const of = new Setting(null);
  const request = await runningWork(of.line);
  await beginWork(of, request);
  expect(of.computers.started).toEqual([]);
  expect(await of.line.read(request)).toMatchObject({ outcome: "COULD_NOT_START" });
});

it("gives the result until the Runtime has it and the computer is gone, and then never again", async () =>
{
  const of = new Setting();
  const request = await runningWork(of.line);
  const result = { text: "Pronto", files: [{ name: "a.pdf", contentType: "application/pdf", bytes: 3 }] };
  await of.storage.put(`app/tenant/helper/ana/works/${request.id}/result.json`, {
    bytes: Buffer.from(JSON.stringify(result)),
    contentType: "application/json",
  });
  await of.line.end(request, "DONE");
  of.runtimeFailures = 1;
  await settleWorks(of);
  expect(of.given).toEqual([]);
  of.computers.ending = 2;
  await settleWorks(of);
  expect(of.line.unsettled.size).toBe(1);
  await settleWorks(of);
  expect(of.given).toEqual([1, 2].map(() => ({ workId: request.id, outcome: "DONE", result })));
  expect(await settleWorks(of)).toBe(0);
});

it("gives an empty result for a computer that died", async () =>
{
  const of = new Setting();
  const request = await runningWork(of.line);
  await of.line.end(request, "FAILED");
  await settleWorks(of);
  expect(of.given).toEqual([{ workId: request.id, outcome: "FAILED", result: { text: "", files: [] } }]);
});
