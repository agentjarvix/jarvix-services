import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  PipelineConfiguration,
  PipelineConfigurationSchema,
  PipelineState,
  PipelineStateSchema,
  type PipelineStateValues,
} from "../src/application/configurations/pipeline-configuration.ts";
import {
  PipelineCompletion,
  type PipelineCompletionValues,
} from "../src/application/pipelines/pipeline-completion-contract.ts";

const regionId = "0199c19a-0000-7000-8000-000000000001";

class ArchiveParameters
{
  static readonly schema = z.strictObject({ catalogUrl: z.url({ protocol: /^https$/u }) });
  readonly catalogUrl: string;

  constructor(catalogUrl: string)
  {
    this.catalogUrl = ArchiveParameters.schema.parse({ catalogUrl }).catalogUrl;
  }
}

class StreamParameters
{
  static readonly schema = z.strictObject({ topic: z.string().min(1) });
  readonly topic: string;

  constructor(topic: string)
  {
    this.topic = StreamParameters.schema.parse({ topic }).topic;
  }
}

class BatchSettings
{
  static readonly schema = z.strictObject({ batchSize: z.int().positive() });
  readonly batchSize: number;

  constructor(batchSize: number)
  {
    this.batchSize = BatchSettings.schema.parse({ batchSize }).batchSize;
  }
}

describe("shared pipeline contracts", () =>
{
  it("retains both distinct concrete parameter classes without another operational model", () =>
  {
    const archive = new ArchiveParameters("https://example.invalid/catalog");
    const stream = new StreamParameters("fixture-events");
    const first = new PipelineConfiguration({
      regionId,
      pipelineName: "archive-fixture",
      parameters: archive,
    });
    const second = new PipelineConfiguration({
      regionId,
      pipelineName: "stream-fixture",
      parameters: stream,
    });
    expect(first.parameters).toBe(archive);
    expect(first.parameters.catalogUrl).toBe("https://example.invalid/catalog");
    expect(second.parameters).toBe(stream);
    expect(second.parameters.topic).toBe("fixture-events");
  });

  it("reconstructs concrete classes after a JSON serialization boundary", () =>
  {
    const original = new PipelineConfiguration({
      regionId,
      pipelineName: "archive-fixture",
      parameters: new ArchiveParameters("https://example.invalid/catalog"),
    });
    const serialized: unknown = JSON.parse(JSON.stringify(original));
    const envelope = PipelineConfigurationSchema.parse(serialized);
    const parameters = ArchiveParameters.schema.parse(envelope.parameters);
    const restored = new PipelineConfiguration({
      regionId: envelope.regionId,
      pipelineName: envelope.pipelineName,
      parameters: new ArchiveParameters(parameters.catalogUrl),
    });
    expect(restored).toBeInstanceOf(PipelineConfiguration);
    expect(restored.parameters).toBeInstanceOf(ArchiveParameters);
    expect(restored).toEqual(original);
    expect(() => ArchiveParameters.schema.parse({ catalogUrl: "http://example.invalid" })).toThrow();
    expect(() => ArchiveParameters.schema.parse({ topic: "unexpected" })).toThrow();
  });

  it.each([undefined, null, [], "text", 42])("rejects a non-object parameters container: %s", (parameters) =>
  {
    expect(() => new PipelineConfiguration({ regionId, pipelineName: "fixture", parameters })).toThrow();
  });

  it.each(["", " ", "\t\n", "\u2003"])("rejects blank pipeline identity: %j", (pipelineName) =>
  {
    expect(() =>
      new PipelineConfiguration({ regionId, pipelineName, parameters: new StreamParameters("topic") })
    )
      .toThrow();
  });

  it("validates identity and mode/state vocabularies without coercing values", () =>
  {
    expect(() =>
      PipelineConfigurationSchema.parse({
        regionId: "invalid",
        pipelineName: "fixture",
        parameters: {},
      })
    ).toThrow();
    const settings = new BatchSettings(5);
    const values: PipelineStateValues<BatchSettings> = {
      regionId,
      pipelineName: "fixture",
      mode: "LIVE",
      state: "DISABLED",
      settings,
    };
    const control = new PipelineState(values);
    expect(control.settings).toBe(settings);
    expect(control.settings.batchSize).toBe(5);
    expect(() => PipelineStateSchema.parse({ ...values, mode: "OTHER" })).toThrow();
    expect(() => PipelineStateSchema.parse({ ...values, state: "ACTIVE" })).toThrow();
    expect(() => PipelineStateSchema.parse({ ...values, settings: null })).toThrow();
    expect(() => BatchSettings.schema.parse({ batchSize: "5" })).toThrow();
    expect(() => BatchSettings.schema.parse({ batchSize: 0 })).toThrow();
  });

  it("preserves a maximum bigint count as replay-safe decimal text", () =>
  {
    const completion = new PipelineCompletion({
      regionId,
      pipelineName: "fixture",
      inputFingerprint: "opaque-input",
      producerVersion: 1,
      completedAt: "2026-10-12T12:00:00Z",
      recordCount: "9223372036854775807",
      resultDigest: "opaque-digest",
    });
    const restored: unknown = JSON.parse(JSON.stringify(completion));
    expect(PipelineCompletion.schema.parse(restored)).toEqual(completion);
    expect(
      new PipelineCompletion({
        regionId,
        pipelineName: "fixture",
        inputFingerprint: "opaque-input",
        producerVersion: 1,
        completedAt: "2026-10-12T12:00:00Z",
      }).recordCount,
    )
      .toBeUndefined();
  });

  it.each(["-1", "1.5", "01", "invalid", "9223372036854775808"])(
    "rejects invalid record count %s",
    (recordCount) =>
    {
      expect(() =>
        new PipelineCompletion({
          regionId,
          pipelineName: "fixture",
          inputFingerprint: "input",
          producerVersion: 1,
          completedAt: "2026-10-12T12:00:00Z",
          recordCount,
        })
      ).toThrow(z.ZodError);
    },
  );

  it("round-trips an Overture receipt with only aggregate writer refusals", () =>
  {
    const completion = {
      regionId,
      pipelineName: "overture-import",
      inputFingerprint: "frozen-city-input",
      producerVersion: 4,
      completedAt: "2026-10-12T12:00:00Z",
      recordCount: "20",
      overtureSummary: {
        release: "2026-10-07.0",
        refusalCounts: [
          { reason: "NO_USABLE_PHONE", count: 2 },
          { reason: "PHONE_IDENTITY_CONFLICT", count: 1 },
        ],
      },
    } satisfies PipelineCompletionValues;
    const receipt = new PipelineCompletion(completion);
    const restored = PipelineCompletion.parse(JSON.parse(JSON.stringify(receipt)));
    expect(restored.overtureSummary).toEqual(completion.overtureSummary);
    expect(restored.recordCount).toBe("20");
    expect(restored.sourceRefusals).toEqual([]);
    expect(() => new PipelineCompletion({ ...completion, pipelineName: "cnpj-import" })).toThrow(z.ZodError);
    expect(() => new PipelineCompletion({ ...completion, recordCount: undefined })).toThrow(z.ZodError);
    expect(() =>
      new PipelineCompletion({
        ...completion,
        sourceRefusals: [{ reason: "NO_USABLE_PHONE", identifier: { system: "GERS", value: "place" } }],
      })
    ).toThrow(z.ZodError);
    expect(() =>
      new PipelineCompletion({
        ...completion,
        overtureSummary: {
          ...completion.overtureSummary,
          refusalCounts: [{ reason: "NO_USABLE_PHONE", count: -1 }],
        },
      })
    ).toThrow(z.ZodError);
  });

  it("rejects invalid completion metadata and additional execution fields", () =>
  {
    const completion = {
      regionId,
      pipelineName: "fixture",
      inputFingerprint: "input",
      producerVersion: 1,
      completedAt: "2026-10-12T12:00:00Z",
    };
    expect(() => new PipelineCompletion({ ...completion, producerVersion: 0 })).toThrow();
    expect(() => new PipelineCompletion({ ...completion, producerVersion: 2147483648 })).toThrow();
    expect(() => new PipelineCompletion({ ...completion, inputFingerprint: " " })).toThrow();
    expect(() => new PipelineCompletion({ ...completion, completedAt: "infinity" })).toThrow();
    expect(() => PipelineCompletion.schema.parse({ ...completion, executionStatus: "SUCCESS" })).toThrow();
  });
});
