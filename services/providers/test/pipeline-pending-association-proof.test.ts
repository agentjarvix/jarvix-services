import { describe, expect, it } from "vitest";
import { PipelineCompletion } from "../src/application/pipelines/pipeline-completion-contract.ts";

const base = {
  regionId: "019b0000-0000-7000-8000-000000000101",
  pipelineName: "cnpj-import",
  inputFingerprint: "fingerprint",
  producerVersion: 1,
  completedAt: "2026-10-01T00:00:00Z",
};
const refusal = { identifier: { system: "CNPJ", value: "12345678000190" }, reason: "NO_USABLE_PHONE" };

describe("completed pipeline source refusals", () =>
{
  it.each(["cnpj-import", "overture-import"])(
    "retains a source refusal without an association queue for %s",
    (pipelineName) =>
    {
      expect(PipelineCompletion.parse({ ...base, pipelineName, sourceRefusals: [refusal] }).sourceRefusals)
        .toEqual([refusal]);
    },
  );
  it.each([null, {}, "invalid", [null], [{}]])("rejects malformed refusal lists", (sourceRefusals) =>
  {
    expect(() => PipelineCompletion.parse({ ...base, sourceRefusals })).toThrow();
  });
  it("rejects the retired pending-association completion field", () =>
  {
    expect(() => PipelineCompletion.parse({ ...base, pendingAssociations: [] })).toThrow();
  });
});
