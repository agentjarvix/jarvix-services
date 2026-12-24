import { expect, it } from "vitest";
import { PipelineCompletion } from "../src/application/pipelines/pipeline-completion-contract.ts";

const base = {
  regionId: "019b0000-0000-7000-8000-000000000101",
  pipelineName: "cnpj",
  inputFingerprint: "fingerprint",
  producerVersion: 1,
  completedAt: "2026-10-01T00:00:00Z",
};
const first = { identifier: { system: "CNPJ", value: "12345678000190" }, reason: "NO_USABLE_PHONE" as const };
const second = {
  identifier: { system: "CNPJ", value: "12345678000271" },
  reason: "PHONE_IDENTITY_CONFLICT" as const,
};

it("retains ordered refusals in the completion tied to its input fingerprint", () =>
{
  const completion = PipelineCompletion.parse({ ...base, sourceRefusals: [first, second] });
  expect(completion.inputFingerprint).toBe("fingerprint");
  expect(completion.sourceRefusals).toEqual([first, second]);
});

it("rejects duplicate or unordered source refusals", () =>
{
  expect(() => PipelineCompletion.parse({ ...base, sourceRefusals: [second, first] })).toThrow();
  expect(() => PipelineCompletion.parse({ ...base, sourceRefusals: [first, first] })).toThrow();
});
