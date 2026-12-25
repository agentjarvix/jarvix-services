import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import pino from "pino";
import { expect, it, vi } from "vitest";
import { OvertureSettings } from "../src/application/configurations/overture-configuration.ts";
import {
  PipelineConfiguration,
  PipelineState,
} from "../src/application/configurations/pipeline-configuration.ts";
import {
  createOvertureBatchProcessor,
  OvertureBatchInputSchema,
} from "../src/application/overture/overture-batch.ts";
import {
  overtureContribution,
  type WriteOvertureSources,
} from "../src/application/overture/overture-provider-output.ts";
import {
  captureOvertureRegionalAdmission,
  createOvertureRegionalAdmissionWorkflow,
} from "../src/application/overture/overture-regional-admission-workflow.ts";
import { createOvertureRegionalScanWorkflow } from "../src/application/overture/overture-regional-scan-workflow.ts";
import { selectOvertureRegionalWork } from "../src/application/overture/overture-regional-selection.ts";
import { createOvertureRegionalWorkflow } from "../src/application/overture/overture-regional-workflow.ts";
import {
  type IOvertureSource,
  type OverturePlace,
} from "../src/application/overture/overture-source-contract.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import type { CityPointsRequest } from "../src/domain/repositories/cities/i-cities.ts";
import { createOvertureBatchWorkflow } from "./support/overture-batch-workflow.ts";
import { providerLookup } from "./support/provider-lookup.ts";

const regionId = "019b0000-0000-7000-8000-000000000001";
const observedAt = "2026-11-25T00:00:00.000Z";
const classification = {
  classifyPoints: (requests: readonly CityPointsRequest[]) =>
    Promise.resolve(
      requests.map((request) => ({ regionId: request.regionId, inside: request.points.map(() => true) })),
    ),
};
const boundary = {
  municipalityCode: null,
  city: "Toronto",
  bbox: [0, 0, 1, 1],
  contentHash: "boundary",
};
const taxonomy = {
  version: "2026-09-23.0",
  contentHash: "taxonomy",
  entries: [{ code: "fixture", label: "Fixture", hierarchy: ["fixture"] }],
};
const input = OvertureBatchInputSchema.parse({
  operationId: "case-operation",
  cursor: { asset: 0, row: 0 },
  admission: {
    regionId,
    mode: "LIVE",
    parameters: {
      catalogUrl: "https://example.invalid/catalog",
      municipalityCode: null,
      categoryRoots: null,
    },
    boundary,
    boundaryRevision: { divisionId: "fixture", release: "2026-09-23.0", boundaryDigest: "a".repeat(64) },
    publication: {
      release: "2026-09-23.0",
      previousRelease: null,
      assets: [{ url: "https://example.invalid/places", size: 100, etag: "fixture", bbox: null }],
      changelog: [],
      taxonomy,
    },
    fingerprint: "a".repeat(64),
    observedAt,
  },
});
const place: OverturePlace = {
  id: "gers-one",
  position: [0.75, 0.25],
  names: ["Fixture"],
  categoryCodes: [],
  phones: ["+12025550123"],
  emails: [],
  links: [],
  addresses: [],
  confidence: null,
  operatingStatus: null,
  contentHash: "source",
};

it("classifies each bounded batch against its frozen revision before writing", async () =>
{
  const outside = { ...place, id: "outside", position: [0.1, 0.9] as const };
  const source = { batch: vi.fn().mockResolvedValue({ places: [place, outside], cursor: null, scanned: 2 }) };
  const providers = {
    ...providerLookup(() => null),
  };
  const classifyPoints = vi.fn()
    .mockResolvedValueOnce([{ regionId, inside: [true, false] }])
    .mockResolvedValueOnce([{ regionId, inside: null }]);
  const write = vi.fn<WriteOvertureSources>((requests) =>
    Promise.resolve(requests.map((request) => ({
      refusal: { identifier: request.identifier, reason: "NO_USABLE_PHONE" as const },
    })))
  );
  const workflow = createOvertureBatchWorkflow(
    source,
    providers,
    () => Promise.resolve(new OvertureSettings(60, 2, 2, null, null)),
    write,
    pino({ enabled: false }),
    { classifyPoints },
  );
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "overture-classification" }),
    workflows: { workflow },
    logger: false,
  });
  try
  {
    expect((await (await workflow.createRun({ runId: "valid" })).start({ inputData: input })).status).toBe(
      "success",
    );
    expect(classifyPoints).toHaveBeenCalledWith([{
      regionId,
      revision: input.admission.boundaryRevision,
      points: [place.position, outside.position],
    }]);
    expect(write.mock.calls[0]?.[0].map((request) => request.identifier.value)).toEqual(["gers-one"]);
    // The whole batch asks for its retained Providers once, with only the candidates inside the boundary.
    expect(providers.findByIdentifiers).toHaveBeenCalledOnce();
    expect(providers.findByIdentifiers).toHaveBeenCalledWith([{ system: "GERS", value: "gers-one" }]);
    expect(
      (await (await workflow.createRun({ runId: "revision-changed" })).start({ inputData: input })).status,
    )
      .toBe("failed");
    expect(write).toHaveBeenCalledOnce();
  }
  finally
  {
    await mastra.shutdown();
  }
});

it("skips retained facts and confirms the batch only after its writes", async () =>
{
  const contribution = overtureContribution(
    place,
    regionId,
    input.admission.boundary,
    input.admission.publication.taxonomy,
    "2026-08-24.0",
    observedAt,
  );
  const retained = Provider.fromSource(
    contribution,
    { system: "GERS", value: place.id },
    "019b0000-0000-7000-8000-000000000003",
    observedAt,
  );
  const source = {
    batch: vi.fn().mockResolvedValue({
      places: [place, { ...place, id: "gers-two", phones: ["+12025550124"] }],
      cursor: { asset: 0, row: 2 },
      scanned: 2,
    }),
  };
  const providers = {
    ...providerLookup((id) => id.value === place.id ? retained : null),
  };
  let release: () => void = () =>
  {};
  let entered: () => void = () =>
  {};
  const gate = new Promise<void>((resolve) => release = resolve);
  const called = new Promise<void>((resolve) => entered = resolve);
  const write = vi.fn<WriteOvertureSources>(async (requests) =>
  {
    entered();
    await gate;
    return requests.map((request) => ({
      refusal: {
        identifier: { system: "GERS", value: request.identifier.value },
        reason: "NO_USABLE_PHONE" as const,
      },
    }));
  });
  const workflow = createOvertureBatchWorkflow(
    source,
    providers,
    () => Promise.resolve(new OvertureSettings(60, 2, 2, null, null)),
    write,
    pino({ enabled: false }),
    classification,
  );
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "overture-batch-test" }),
    workflows: { workflow },
    logger: false,
  });
  try
  {
    const run = await workflow.createRun({ runId: "batch" });
    const pending = run.start({ inputData: input });
    await called;
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]?.[0]).toHaveLength(1);
    expect(write.mock.calls[0]?.[0][0]?.identifier.value).toBe("gers-two");
    expect(providers.findByIdentifiers).toHaveBeenCalledOnce();
    expect(providers.findByIdentifiers).toHaveBeenCalledWith([
      { system: "GERS", value: "gers-one" },
      { system: "GERS", value: "gers-two" },
    ]);
    release();
    const result = await pending;
    expect(result.status).toBe("success");
    if (result.status !== "success") throw new Error("Expected confirmed batch");
    expect(result.result).toEqual({
      nextCursor: { asset: 0, row: 2 },
      scanned: 2,
      skipped: 1,
      submitted: 1,
      refusals: [{ identifier: { system: "GERS", value: "gers-two" }, reason: "NO_USABLE_PHONE" }],
    });
  }
  finally
  {
    release();
    await mastra.shutdown();
  }
});

it("updates a retained closed place without creating a new closed place", async () =>
{
  const retained = Provider.fromSource(
    overtureContribution(
      place,
      regionId,
      input.admission.boundary,
      taxonomy,
      input.admission.publication.release,
      observedAt,
    ),
    { system: "GERS", value: place.id },
    "019b0000-0000-7000-8000-000000000003",
    observedAt,
  );
  const source = {
    batch: vi.fn().mockResolvedValue({
      places: [
        { ...place, operatingStatus: "permanently_closed" },
        { ...place, id: "new-closed", confidence: 0 },
      ],
      cursor: null,
      scanned: 2,
    }),
  };
  const providers = {
    ...providerLookup((id) => id.value === place.id ? retained : null),
  };
  const write = vi.fn<WriteOvertureSources>((requests) =>
    Promise.resolve(requests.map((request) => ({
      refusal: { identifier: request.identifier, reason: "NO_USABLE_PHONE" as const },
    })))
  );
  const workflow = createOvertureBatchWorkflow(
    source,
    providers,
    () => Promise.resolve(new OvertureSettings(60, 2, 2, null, null)),
    write,
    pino({ enabled: false }),
    classification,
  );
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "overture-closed" }),
    workflows: { workflow },
    logger: false,
  });
  try
  {
    const result = await (await workflow.createRun()).start({ inputData: input });
    expect(result.status).toBe("success");
    expect(write.mock.calls[0]?.[0].map((request) => request.identifier.value)).toEqual([place.id]);
  }
  finally
  {
    await mastra.shutdown();
  }
});

it("does not change a retained Overture source missing from a new scan", async () =>
{
  const original = overtureContribution(
    place,
    regionId,
    input.admission.boundary,
    taxonomy,
    "2026-08-24.0",
    observedAt,
  );
  const retained = Provider.fromSource(
    original,
    { system: "GERS", value: place.id },
    "019b0000-0000-7000-8000-000000000003",
    observedAt,
  );
  const source = { batch: vi.fn().mockResolvedValue({ places: [], cursor: null, scanned: 0 }) };
  const providers = {
    ...providerLookup(() => retained),
  };
  const write = vi.fn<WriteOvertureSources>();
  const workflow = createOvertureBatchWorkflow(
    source,
    providers,
    () => Promise.resolve(new OvertureSettings(60, 2, 2, null, null)),
    write,
    pino({ enabled: false }),
    classification,
  );
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "overture-omission" }),
    workflows: { workflow },
    logger: false,
  });
  try
  {
    const result = await (await workflow.createRun()).start({ inputData: input });
    expect(result.status).toBe("success");
    expect(write).not.toHaveBeenCalled();
    expect(providers.findByIdentifiers).not.toHaveBeenCalled();
    expect(retained.sources[0]?.sourceRelease).toBe("2026-08-24.0");
  }
  finally
  {
    await mastra.shutdown();
  }
});

it("advances a regional scan only after each batch is confirmed", async () =>
{
  const source = {
    batch: vi.fn<IOvertureSource["batch"]>()
      .mockResolvedValueOnce({ places: [place], cursor: { asset: 0, row: 1 }, scanned: 1 })
      .mockResolvedValueOnce({ places: [{ ...place, id: "second" }], cursor: null, scanned: 1 }),
  };
  const providers = {
    ...providerLookup(() => null),
  };
  const writeTimes: number[] = [];
  const write = vi.fn<WriteOvertureSources>((requests) =>
  {
    writeTimes.push(Date.now());
    return Promise.resolve(requests.map((request) => ({
      refusal: { identifier: request.identifier, reason: "NO_USABLE_PHONE" as const },
    })));
  });
  const batch = createOvertureBatchProcessor(
    source,
    providers,
    () => Promise.resolve(new OvertureSettings(60, 1, 1, null, null)),
    write,
    pino({ enabled: false }),
    classification,
  );
  const workflow = createOvertureRegionalScanWorkflow(batch, pino({ enabled: false }));
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "overture-scan" }),
    workflows: { workflow },
    logger: false,
  });
  try
  {
    const result = await (await workflow.createRun()).start({
      inputData: {
        operationId: input.operationId,
        admission: {
          ...input.admission,
          loadProfile: {
            catalogUrl: "https://example.invalid/catalog",
            intervalSeconds: 60,
            scanBatchSize: 1,
            writeBatchSize: 1,
            writeBatchGapMs: 120,
          },
        },
      },
    });
    expect(result.status).toBe("success");
    if (result.status !== "success") throw new Error("Expected a confirmed scan");
    expect(result.result).toMatchObject({ cursor: null, scanned: 2, submitted: 2, refused: 2 });
    expect(write).toHaveBeenCalledTimes(2);
    expect((writeTimes[1] ?? 0) - (writeTimes[0] ?? 0)).toBeGreaterThanOrEqual(100);
    expect(source.batch.mock.calls.map((call) => call[1])).toEqual([
      { asset: 0, row: 0 },
      { asset: 0, row: 1 },
    ]);
  }
  finally
  {
    await mastra.shutdown();
  }
});

it("pins the published international Division boundary and release for a regional scan", async () =>
{
  const settings = new OvertureSettings(60, 1, 1, null, null);
  const repository = {
    readConfiguration: vi.fn().mockResolvedValue(
      new PipelineConfiguration({ regionId, pipelineName: "overture-import", parameters: {} }),
    ),
    readState: vi.fn().mockResolvedValue(
      new PipelineState({
        regionId,
        pipelineName: "overture-import",
        mode: "LIVE",
        state: "ENABLED",
        settings: {},
      }),
    ),
    recordCompletion: vi.fn((receipt) => Promise.resolve(receipt)),
    readCompletion: vi.fn().mockResolvedValue(null),
  };
  const revision = { divisionId: "toronto", release: "2026-09-23.0", boundaryDigest: "a".repeat(64) };
  const cities = {
    readRegions: vi.fn().mockResolvedValue([{
      id: regionId,
      name: "Toronto",
      kind: "CITY",
      municipalityCode: null,
      countryCode: "CA",
      deleted: false,
      boundaryDigest: revision.boundaryDigest,
    }]),
    readBoundaries: vi.fn().mockResolvedValue([{
      regionId,
      revision,
      bbox: [0, 0, 1, 1],
      wkb: new Uint8Array(),
    }]),
  };
  const source = {
    releases: vi.fn().mockResolvedValue(["2026-08-24.0", "2026-09-23.0"]),
    publication: vi.fn().mockResolvedValue(input.admission.publication),
    batch: vi.fn().mockResolvedValue({
      places: [{ ...place, phones: ["4165550123"] }],
      cursor: null,
      scanned: 1,
    }),
  };
  const providers = {
    ...providerLookup(() => null),
  };
  const write = vi.fn<WriteOvertureSources>((requests) =>
    Promise.resolve(requests.map((request) => ({
      refusal: { identifier: request.identifier, reason: "NO_USABLE_PHONE" as const },
    })))
  );
  const logger = pino({ enabled: false });
  const readProfile = () =>
    Promise.resolve({
      catalogUrl: "https://example.invalid/catalog",
      intervalSeconds: 60,
      scanBatchSize: 1,
      writeBatchSize: 1,
      writeBatchGapMs: 1000,
    });
  const admission = createOvertureRegionalAdmissionWorkflow(
    repository,
    cities,
    source,
    logger,
    readProfile,
  );
  const batch = createOvertureBatchProcessor(
    source,
    providers,
    () => Promise.resolve(settings),
    write,
    logger,
    classification,
  );
  const workflow = createOvertureRegionalWorkflow(
    admission,
    createOvertureRegionalScanWorkflow(batch, logger),
    repository,
  );
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "overture-regional" }),
    workflows: { workflow },
    logger: false,
  });
  try
  {
    const pinned = await captureOvertureRegionalAdmission(repository, cities, source, readProfile, [
      regionId,
      "LIVE",
    ], new AbortController().signal);
    const result = await (await workflow.createRun({ runId: "regional" })).start({ inputData: pinned });
    expect(result.status).toBe("success");
    if (result.status !== "success") throw new Error("Expected regional acquisition");
    expect(pinned.boundaryRevision).toEqual(revision);
    expect(pinned.boundary.countryCode).toBe("CA");
    expect(write.mock.calls[0]?.[0][0]?.contribution.contactCandidates).toMatchObject([
      { kind: "PHONE", value: "4165550123", countryCode: "CA" },
    ]);
    expect(pinned.publication.release).toBe("2026-09-23.0");
    expect(pinned.loadProfile).toEqual({
      catalogUrl: "https://example.invalid/catalog",
      intervalSeconds: 60,
      scanBatchSize: 1,
      writeBatchSize: 1,
      writeBatchGapMs: 1000,
    });
    expect(source.publication.mock.calls[0]?.slice(0, 2)).toEqual([
      "https://example.invalid/catalog",
      "2026-09-23.0",
    ]);
    expect(cities.readBoundaries).toHaveBeenCalledWith([regionId]);
    expect(pinned.boundary).not.toHaveProperty("polygons");
    expect(result.result).toMatchObject({
      regionId,
      inputFingerprint: pinned.fingerprint,
      recordCount: "0",
      sourceRefusals: [],
      overtureSummary: {
        release: "2026-09-23.0",
        refusalCounts: [{ reason: "NO_USABLE_PHONE", count: 1 }],
      },
    });
    expect(repository.recordCompletion).toHaveBeenCalledOnce();
    expect(result.result.overtureSummary?.startedAt).toMatch(/^\d{4}-/u);
    expect(result.result.overtureSummary?.durationMs).toBeGreaterThanOrEqual(0);
    repository.recordCompletion.mockRejectedValueOnce(new Error("receipt unavailable"));
    const withoutReceipt = await (await workflow.createRun({ runId: "receipt-failure" })).start({
      inputData: pinned,
    });
    expect(withoutReceipt.status).toBe("failed");
    const controls = {
      enabled: vi.fn().mockResolvedValue([{ regionId, mode: "LIVE" }]),
      regions: vi.fn().mockResolvedValue([]),
    };
    source.releases.mockClear();
    source.publication.mockClear();
    const due = await selectOvertureRegionalWork(
      new Date("2026-11-25T00:00:00Z"),
      controls,
      repository,
      cities,
      source,
      readProfile,
      new AbortController().signal,
      pinned.publication,
    );
    expect(due.size).toBe(1);
    expect([...due.values()][0]?.inputData).toMatchObject({ regionId, fingerprint: pinned.fingerprint });
    const nextTick = await selectOvertureRegionalWork(
      new Date("2026-11-25T00:00:01Z"),
      controls,
      repository,
      cities,
      source,
      readProfile,
      new AbortController().signal,
      pinned.publication,
    );
    expect(nextTick.size).toBe(1);
    expect([...nextTick.keys()][0]).not.toBe([...due.keys()][0]);
    expect(source.releases).not.toHaveBeenCalled();
    expect(source.publication).not.toHaveBeenCalled();
    repository.readCompletion.mockResolvedValue(result.result);
    expect(
      (await selectOvertureRegionalWork(
        new Date(),
        controls,
        repository,
        cities,
        source,
        readProfile,
        new AbortController().signal,
      )).size,
    ).toBe(0);
    source.publication.mockResolvedValue({
      ...input.admission.publication,
      taxonomy: { ...taxonomy, contentHash: "changed" },
    });
    const changed = await (await workflow.createRun({ runId: "changed" })).start({ inputData: pinned });
    expect(changed.status).toBe("failed");
    expect(source.batch).toHaveBeenCalledTimes(2);
    expect(repository.recordCompletion).toHaveBeenCalledTimes(2);
    source.publication.mockResolvedValue({
      ...input.admission.publication,
      assets: input.admission.publication.assets.map((asset) => ({ ...asset, etag: "changed" })),
    });
    expect((await (await workflow.createRun({ runId: "changed-asset" })).start({ inputData: pinned })).status)
      .toBe("failed");
    expect(source.batch).toHaveBeenCalledTimes(2);
    source.publication.mockResolvedValue(input.admission.publication);
    cities.readBoundaries.mockResolvedValueOnce([{
      regionId,
      revision: { ...revision, boundaryDigest: "b".repeat(64) },
      bbox: [0, 0, 1, 1],
      wkb: new Uint8Array(),
    }]);
    expect(
      (await (await workflow.createRun({ runId: "changed-boundary" })).start({ inputData: pinned })).status,
    )
      .toBe("failed");
    expect(source.batch).toHaveBeenCalledTimes(2);
    cities.readBoundaries.mockResolvedValueOnce([]);
    expect(
      (await selectOvertureRegionalWork(
        new Date(),
        controls,
        repository,
        cities,
        source,
        readProfile,
        new AbortController().signal,
        pinned.publication,
      )).size,
    ).toBe(0);
    repository.readState.mockResolvedValue(
      new PipelineState({
        regionId,
        pipelineName: "overture-import",
        mode: "LIVE",
        state: "DISABLED",
        settings: {},
      }),
    );
    expect(
      (await selectOvertureRegionalWork(
        new Date(),
        controls,
        repository,
        cities,
        source,
        readProfile,
        new AbortController().signal,
      )).size,
    ).toBe(0);
    repository.readState.mockResolvedValue(
      new PipelineState({
        regionId,
        pipelineName: "overture-import",
        mode: "LIVE",
        state: "ENABLED",
        settings: {},
      }),
    );
    source.releases.mockResolvedValue(["2026-09-23.0", "2026-10-21.0"]);
    source.publication.mockResolvedValue({ ...input.admission.publication, release: "2026-10-21.0" });
    repository.readCompletion.mockResolvedValue(null);
    expect(
      (await selectOvertureRegionalWork(
        new Date(),
        controls,
        repository,
        cities,
        source,
        readProfile,
        new AbortController().signal,
      )).size,
    ).toBe(1);
  }
  finally
  {
    await mastra.shutdown();
  }
});

it("pauses at a confirmed batch boundary and resumes without advancing while disabled", async () =>
{
  let enabled = true;
  let paused: () => void = () =>
  {};
  const pauseObserved = new Promise<void>((resolve) => paused = resolve);
  const source = {
    batch: vi.fn<IOvertureSource["batch"]>()
      .mockResolvedValueOnce({ places: [place], cursor: { asset: 0, row: 1 }, scanned: 1 })
      .mockResolvedValueOnce({ places: [{ ...place, id: "second" }], cursor: null, scanned: 1 }),
  };
  const providers = {
    ...providerLookup(() => null),
  };
  const write = vi.fn<WriteOvertureSources>((requests) =>
  {
    if (requests[0]?.identifier.value === place.id) enabled = false;
    return Promise.resolve(requests.map((request) => ({
      refusal: { identifier: request.identifier, reason: "NO_USABLE_PHONE" as const },
    })));
  });
  const batch = createOvertureBatchProcessor(
    source,
    providers,
    () =>
    {
      if (!enabled)
      {
        paused();
        return Promise.reject(new OvertureImportError("OVERTURE_CONTROL_PAUSED", true));
      }
      return Promise.resolve(new OvertureSettings(60, 1, 1, null, null));
    },
    write,
    pino({ enabled: false }),
    classification,
  );
  const workflow = createOvertureRegionalScanWorkflow(batch, pino({ enabled: false }));
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "overture-pause" }),
    workflows: { workflow },
    logger: false,
  });
  try
  {
    const run = await workflow.createRun();
    const pending = run.start({ inputData: { operationId: input.operationId, admission: input.admission } });
    await pauseObserved;
    expect(source.batch).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    enabled = true;
    const result = await pending;
    expect(result.status).toBe("success");
    expect(write).toHaveBeenCalledTimes(2);
  }
  finally
  {
    enabled = true;
    await mastra.shutdown();
  }
}, 10000);
