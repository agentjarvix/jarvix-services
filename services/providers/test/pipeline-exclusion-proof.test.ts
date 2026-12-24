import { describe, expect, it } from "vitest";
import { PipelineCompletion } from "../src/application/pipelines/pipeline-completion-contract.ts";

const base = {
  regionId: "019b0000-0000-7000-8000-000000000101",
  pipelineName: "cnpj-import",
  inputFingerprint: "fingerprint",
  producerVersion: 1,
  completedAt: "2026-10-01T00:00:00Z",
};
const first = {
  identifier: { system: "CNPJ", value: "12345678000190" },
  reason: "PHONE_IDENTITY_CONFLICT" as const,
  retained: {
    providerId: "019b0000-0000-7000-8000-000000000101",
    providerSourceProjectionHash: "a".repeat(64),
  },
};

describe("completed pipeline source refusal proof", () =>
{
  it("preserves the retained source proof through JSON serialization", () =>
  {
    const completion = PipelineCompletion.parse(
      JSON.parse(JSON.stringify({ ...base, sourceRefusals: [first] })),
    );
    expect(completion.sourceRefusals).toEqual([first]);
    expect(completion.inputFingerprint).toBe(base.inputFingerprint);
  });
  it("rejects malformed retained proofs and repeated identities", () =>
  {
    for (
      const retained of [
        { ...first.retained, providerId: "invalid" },
        { ...first.retained, providerSourceProjectionHash: "invalid" },
        {},
      ]
    )
    {
      expect(() => PipelineCompletion.parse({ ...base, sourceRefusals: [{ ...first, retained }] })).toThrow();
    }
    expect(() => PipelineCompletion.parse({ ...base, sourceRefusals: [first, first] })).toThrow();
  });
  it("retains an empty refusal list when there are no refusals", () =>
  {
    expect(PipelineCompletion.parse(base).sourceRefusals).toEqual([]);
  });
});
