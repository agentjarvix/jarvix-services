import pino from "pino";
import { expect, it, vi } from "vitest";
import { OvertureSettings } from "../src/application/configurations/overture-configuration.ts";
import {
  OvertureProviderOutput,
  type WriteOvertureSources,
} from "../src/application/overture/overture-provider-output.ts";
import { PipelineCompletion } from "../src/application/pipelines/pipeline-completion-contract.ts";
import type { IProviderRepository } from "../src/domain/repositories/provider/i-provider-repository.ts";

it("reports a refused source and preserves it when the same group is retried", async () =>
{
  const identifier = { system: "GERS", value: "place" };
  const refusal = { identifier, reason: "NO_USABLE_PHONE" as const };
  const request = {
    requestId: "one",
    identifier,
    contribution: {
      sources: [{
        system: "OVERTURE",
        recordId: "place",
        presence: "PRESENT" as const,
        observedAt: "2026-10-01T00:00:00Z",
        assessedAt: "2026-10-01T00:00:00Z",
        producerVersion: 1,
      }],
    },
  };
  const providers: IProviderRepository = {
    search: vi.fn(),
    read: vi.fn(),
    findByIdentifier: vi.fn(),
    findByIdentifiers: vi.fn(),
    refresh: vi.fn(),
    openSourceView: vi.fn(),
    sourcePage: vi.fn(),
    closeSourceView: vi.fn(),
    delete: vi.fn(),
  };
  const write = vi.fn<WriteOvertureSources>().mockResolvedValue([{ refusal }]);
  const settings = OvertureSettings.parse({
    intervalSeconds: 1,
    scanBatchSize: 1,
    writeBatchSize: 1,
    releaseFrom: null,
    releaseThrough: null,
  });
  const output = new OvertureProviderOutput(
    providers,
    write,
    () => Promise.resolve(settings),
    new AbortController().signal,
    pino({ enabled: false }),
  );
  const first = await output.writeGroup("operation", [request], { previous: null, sourceRefusals: [] });
  expect(first.sourceRefusals).toEqual([refusal]);
  expect(await output.writeGroup("operation", [request], first)).toEqual(first);
  expect(write).toHaveBeenCalledTimes(1);
});

it("orders mixed-case refusals for a valid completion receipt", async () =>
{
  const identifiers = ["a", "B"].map((value) => ({ system: "GERS", value }));
  const requests = identifiers.map((identifier) => ({
    requestId: identifier.value,
    identifier,
    contribution: {
      sources: [{
        system: "OVERTURE",
        recordId: identifier.value,
        presence: "PRESENT" as const,
        observedAt: "2026-10-01T00:00:00Z",
        assessedAt: "2026-10-01T00:00:00Z",
        producerVersion: 1,
      }],
    },
  }));
  const providers: IProviderRepository = {
    search: vi.fn(),
    read: vi.fn(),
    findByIdentifier: vi.fn(),
    findByIdentifiers: vi.fn(),
    refresh: vi.fn(),
    openSourceView: vi.fn(),
    sourcePage: vi.fn(),
    closeSourceView: vi.fn(),
    delete: vi.fn(),
  };
  const write = vi.fn<WriteOvertureSources>().mockResolvedValue(
    identifiers.map((identifier) => ({ refusal: { identifier, reason: "NO_USABLE_PHONE" as const } })),
  );
  const settings = OvertureSettings.parse({
    intervalSeconds: 1,
    scanBatchSize: 1,
    writeBatchSize: 2,
    releaseFrom: null,
    releaseThrough: null,
  });
  const output = new OvertureProviderOutput(
    providers,
    write,
    () => Promise.resolve(settings),
    new AbortController().signal,
    pino({ enabled: false }),
  );
  const progress = await output.writeGroup("operation", requests, { previous: null, sourceRefusals: [] });
  const completion = PipelineCompletion.parse({
    regionId: "019b0000-0000-7000-8000-000000000101",
    pipelineName: "overture-import",
    inputFingerprint: "input",
    producerVersion: 1,
    completedAt: "2026-10-01T00:00:00Z",
    sourceRefusals: progress.sourceRefusals,
  });
  expect(completion.sourceRefusals.map((value) => value.identifier.value)).toEqual(["B", "a"]);
});
