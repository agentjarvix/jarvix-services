import { PostgresStore } from "@mastra/pg";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import { type CrashHold, createOvertureCrashFixture } from "./support/overture-regional-crash-fixture.ts";

let postgres: DatabaseEnvironment | undefined;
let connectionString: string;
let storage: PostgresStore;

beforeAll(async () =>
{
  postgres = await startDatabaseEnvironment();
  connectionString = postgres.connectionUrl("providers_owner");
  storage = new PostgresStore({
    id: "overture-crash-test",
    connectionString,
    schemaName: "overture_regional_crash",
    max: 6,
  });
  await storage.init();
});

afterAll(async () =>
{
  await storage.close();
  await postgres?.stop();
});

describe("Overture regional native recovery through the scan loop", () =>
{
  it.each<CrashHold>(["before-confirmation", "after-confirmation"])(
    "restarts %s after process loss",
    async (hold) =>
    {
      const fixtureStorage = new PostgresStore({
        id: `overture-crash-${hold}`,
        connectionString,
        schemaName: "overture_regional_crash",
        max: 4,
      });
      await fixtureStorage.init();
      const fixture = createOvertureCrashFixture(fixtureStorage, "none", () =>
      {});
      const child = fork(new URL("./support/overture-regional-crash-worker.ts", import.meta.url), [
        connectionString,
        hold,
      ], {
        execArgv: [
          "--import",
          fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url)),
        ],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      let stderr = "";
      child.stderr?.on("data", (chunk: unknown) =>
      {
        if (Buffer.isBuffer(chunk)) stderr += chunk.toString("utf8");
      });
      try
      {
        const held = await new Promise<unknown>((resolve, reject) =>
        {
          const timer = setTimeout(
            () => reject(new Error(`Crash worker did not reach hold: ${stderr}`)),
            15000,
          );
          child.once("message", (message: unknown) =>
          {
            clearTimeout(timer);
            resolve(message);
          });
          child.once("error", reject);
          child.once("exit", () => reject(new Error(`Crash worker exited: ${stderr}`)));
        });
        expect(held).toEqual({ kind: "held" });
        child.kill("SIGKILL");
        await exited;
        const workflows = await storage.getStore("workflows");
        if (workflows === undefined) throw new Error("Workflow storage required");
        const runId = `crash-${hold}`;
        // Mastra claims ownership against PostgreSQL's clock, not the test process clock.
        while ((await workflows.getRunOwnership({ runId }))?.live === true)
        {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const result = await (await fixture.workflow.createRun({ runId })).restart();
        expect(result.status).toBe("success");
        // The regional run resumes inside the scan loop from the cursor its last finished batch left, and the step
        // reads the city input, with its whole taxonomy, from the scan's own input.
        expect(fixture.cursors).toEqual(hold === "before-confirmation" ? [0, 1] : [1]);
        expect(fixture.writes).toEqual(
          hold === "before-confirmation"
            ? ["crash-one", "crash-two"]
            : ["crash-two"],
        );
        expect(fixture.descriptions).toEqual(
          hold === "before-confirmation" ? ["Fixture B", "Fixture B"] : ["Fixture B"],
        );
      }
      finally
      {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
        await fixture.mastra.shutdown();
      }
    },
    90000,
  );
});
