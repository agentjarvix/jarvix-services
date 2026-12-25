import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createOvertureRecoveryWorkflow } from "../src/application/overture/overture-recovery-workflow.ts";

const StageInputSchema = z.looseObject({});

const StageOutputSchema = z.strictObject({ done: z.boolean() });

describe("Overture stage failure line", () =>
{
  // Selection and publication stages carry the region at the top, boundary reads in `selection`, batch stages in
  // `admission`: production logged a null region for the batch stages.
  it.each([
    ["at the top", { regionId: "city-1" }],
    ["in its selection", { selection: { regionId: "city-1" }, cursor: 0 }],
    ["in its admission", { admission: { regionId: "city-1" }, cursor: null }],
  ])(
    "names the region, the run and every wrapped cause of a failed stage with the region %s",
    async (_where, input) =>
    {
      const lines: string[] = [];
      const logger = pino({ level: "warn" }, { write: (line: string) => void lines.push(line) });
      const transport = new DOMException("The operation timed out.", "TimeoutError");
      const workflow = createOvertureRecoveryWorkflow(
        "stage-under-test",
        StageInputSchema,
        StageOutputSchema,
        () => Promise.reject(new OvertureImportError("OVERTURE_SOURCE_INVALID", false, { cause: transport })),
        logger,
      );
      const run = await workflow.createRun({ runId: "failing-run" });
      expect((await run.start({ inputData: input })).status).toBe("failed");
      expect(lines.map((line): unknown => JSON.parse(line))).toContainEqual(expect.objectContaining({
        event: "overture_step_failed",
        stage: "stage-under-test",
        failureCode: "OVERTURE_SOURCE_INVALID",
        runId: "failing-run",
        regionId: "city-1",
        causes: ["OvertureImportError: OVERTURE_SOURCE_INVALID", "TimeoutError: The operation timed out."],
      }));
    },
  );
});
