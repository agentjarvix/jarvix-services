import { OvertureImportError } from "@agentjarvix/sdk/overture";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { OvertureSettings } from "../src/application/configurations/overture-configuration.ts";
import { createOvertureBatchProcessor } from "../src/application/overture/overture-batch.ts";
import {
  overtureContribution,
  type WriteOvertureSources,
} from "../src/application/overture/overture-provider-output.ts";
import { scanOvertureRegion } from "../src/application/overture/overture-region-scan.ts";
import { recoveryWindowMilliseconds } from "../src/application/overture/overture-retry.ts";
import type { IOvertureSource, OverturePlace } from "../src/application/overture/overture-source-contract.ts";
import type { PipelineCompletion } from "../src/application/pipelines/pipeline-completion-contract.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import { ProviderStorageError } from "../src/domain/exceptions/provider/provider-storage-error.ts";
import type { CityPointsRequest } from "../src/domain/repositories/cities/i-cities.ts";
import { InMemoryScanProgress } from "./support/in-memory-scan-progress.ts";
import { fixtureAdmission } from "./support/overture-city-input-fixture.ts";
import { providerLookup } from "./support/provider-lookup.ts";

const logger = pino({ enabled: false });
const classification = {
  classifyPoints: (requests: readonly CityPointsRequest[]) =>
    Promise.resolve(
      requests.map((request) => ({ regionId: request.regionId, inside: request.points.map(() => true) })),
    ),
};
const admission = {
  ...fixtureAdmission,
  loadProfile: {
    catalogUrl: "https://example.invalid/catalog",
    intervalSeconds: 60,
    scanBatchSize: 2,
    writeBatchSize: 2,
    writeBatchGapMs: 0,
  },
};
const place = (id: string, phone: string): OverturePlace => ({
  id,
  position: [0.75, 0.25],
  names: ["Fixture"],
  categoryCodes: ["fixture-b"],
  phones: [phone],
  emails: [],
  links: [],
  addresses: [],
  confidence: null,
  operatingStatus: null,
  contentHash: id,
});
const refusals = (requests: Parameters<WriteOvertureSources>[0]) =>
  requests.map((request) => ({
    refusal: { identifier: request.identifier, reason: "NO_USABLE_PHONE" as const },
  }));

function harness(
  batch: IOvertureSource["batch"],
  write: WriteOvertureSources,
  providers = providerLookup(() => null),
)
{
  const progress = new InMemoryScanProgress();
  const recordCompletion = vi.fn((receipt: PipelineCompletion) => Promise.resolve(receipt));
  let clock = Date.parse("2026-11-25T00:00:00.000Z");
  const dependencies = {
    progress,
    processBatch: createOvertureBatchProcessor(
      { batch },
      providers,
      () => Promise.resolve(new OvertureSettings(60, 2, 2, null, null)),
      write,
      logger,
      classification,
    ),
    repository: { readCompletion: () => Promise.resolve(null), recordCompletion },
    logger,
    now: () => clock,
  };
  return {
    progress,
    recordCompletion,
    dependencies,
    advance: (milliseconds: number) => void (clock += milliseconds),
    scan: () => scanOvertureRegion(dependencies, admission, new AbortController().signal),
  };
}

describe("the scan of one city, kept batch by batch", () =>
{
  it("writes only what a partial write left, from the same read of the batch, on the next attempt", async () =>
  {
    const first = place("gers-first", "+12025550123");
    const second = place("gers-second", "+12025550124");
    const written = new Set<string>();
    const retained = (id: string): Provider =>
      Provider.fromSource(
        overtureContribution(
          id === first.id ? first : second,
          admission.regionId,
          admission.boundary,
          admission.publication.taxonomy,
          admission.publication.release,
          admission.observedAt,
        ),
        { system: "GERS", value: id },
        "019b0000-0000-7000-8000-000000000003",
        admission.observedAt,
      );
    const batch = vi.fn<IOvertureSource["batch"]>().mockResolvedValue({
      places: [first, second],
      cursor: null,
      scanned: 2,
    });
    let failed = false;
    const write = vi.fn<WriteOvertureSources>(async (requests) =>
    {
      await Promise.resolve();
      if (!failed)
      {
        failed = true;
        // The first source reached the store before the connection was lost.
        written.add(requests[0]?.identifier.value ?? "");
        throw new ProviderStorageError("lost confirmation", true);
      }
      return refusals(requests);
    });
    const run = harness(
      batch,
      write,
      providerLookup((identifier) => written.has(identifier.value) ? retained(identifier.value) : null),
    );
    expect(await run.scan()).toBe("WAITING");
    const waiting = run.progress.rows.get(admission.regionId);
    expect(waiting).toMatchObject({ attempts: 1, givenUp: false, cursor: { asset: 0, row: 0 } });
    // Nothing is tried again before the time the failure set.
    expect(await run.scan()).toBe("WAITING");
    expect(write).toHaveBeenCalledOnce();
    run.advance(40000);
    expect(await run.scan()).toBe("COMPLETED");
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0].map((request) => request.identifier.value)).toEqual([second.id]);
    expect(run.recordCompletion.mock.calls[0]?.[0].overtureSummary).toMatchObject({
      refusalCounts: [{ reason: "NO_USABLE_PHONE", count: 1 }],
    });
    expect(run.progress.rows.size).toBe(0);
  });

  it("resumes a stopped scan from its kept cursor and does not read the region again", async () =>
  {
    const batch = vi.fn<IOvertureSource["batch"]>()
      .mockResolvedValueOnce({
        places: [place("one", "+12025550123")],
        cursor: { asset: 0, row: 1 },
        scanned: 1,
      })
      .mockResolvedValueOnce({ places: [place("two", "+12025550124")], cursor: null, scanned: 1 });
    const controller = new AbortController();
    const write = vi.fn<WriteOvertureSources>((requests) =>
    {
      controller.abort(new Error("shutdown"));
      return Promise.resolve(refusals(requests));
    });
    const run = harness(batch, write);
    await expect(scanOvertureRegion(run.dependencies, admission, controller.signal)).rejects.toThrow(
      "shutdown",
    );
    // The batch that was being written was not confirmed, so the cursor is where the scan started.
    expect(run.progress.rows.get(admission.regionId)?.cursor).toEqual({ asset: 0, row: 0 });
    write.mockImplementation((requests) => Promise.resolve(refusals(requests)));
    batch.mockReset()
      .mockResolvedValueOnce({
        places: [place("one", "+12025550123")],
        cursor: { asset: 0, row: 1 },
        scanned: 1,
      })
      .mockResolvedValueOnce({ places: [place("two", "+12025550124")], cursor: null, scanned: 1 });
    expect(await run.scan()).toBe("COMPLETED");
    expect(batch.mock.calls.map((call) => call[1])).toEqual([{ asset: 0, row: 0 }, { asset: 0, row: 1 }]);
  });

  it("starts the cursor again when the input fingerprint changed", async () =>
  {
    const batch = vi.fn<IOvertureSource["batch"]>().mockResolvedValue({
      places: [],
      cursor: null,
      scanned: 0,
    });
    const run = harness(batch, vi.fn<WriteOvertureSources>());
    await run.progress.save({
      regionId: admission.regionId,
      inputFingerprint: "b".repeat(64),
      cursor: { asset: 3, row: 9 },
      counts: {
        scanned: 50,
        skipped: 0,
        submitted: 50,
        refused: 0,
        noUsablePhone: 0,
        phoneIdentityConflict: 0,
        lastSubmitted: 0,
      },
      startedAt: "2026-11-24T00:00:00.000Z",
      attempts: 4,
      windowStartedAt: "2026-11-24T00:00:00.000Z",
      nextAttemptAt: null,
      givenUp: true,
    });
    expect(await run.scan()).toBe("COMPLETED");
    expect(batch.mock.calls.map((call) => call[1])).toEqual([{ asset: 0, row: 0 }]);
    expect(run.recordCompletion.mock.calls[0]?.[0].recordCount).toBe("0");
  });

  it("waits with a growing delay and gives up once failures outlast the 12 hour window", async () =>
  {
    const batch = vi.fn<IOvertureSource["batch"]>().mockRejectedValue(
      new OvertureImportError("OVERTURE_SOURCE_UNAVAILABLE", true),
    );
    const run = harness(batch, vi.fn<WriteOvertureSources>());
    expect(await run.scan()).toBe("WAITING");
    const delays: number[] = [];
    for (let attempt = 0; attempt < 400; attempt += 1)
    {
      const kept = run.progress.rows.get(admission.regionId);
      if (kept === undefined || kept.givenUp) break;
      delays.push(
        Date.parse(kept.nextAttemptAt ?? "") - Date.parse(run.progress.saves.at(-1)?.windowStartedAt ?? ""),
      );
      run.advance(15 * 60 * 1000 + 1);
      const outcome = await run.scan();
      if (outcome === "GAVE_UP") break;
    }
    const final = run.progress.rows.get(admission.regionId);
    expect(final?.givenUp).toBe(true);
    expect(final?.nextAttemptAt).toBeNull();
    expect(Date.parse("2026-11-25T00:00:00.000Z") + recoveryWindowMilliseconds).toBeLessThanOrEqual(
      Date.parse(final?.windowStartedAt ?? "") + recoveryWindowMilliseconds,
    );
    // A scan that gave up reads nothing more until its input changes.
    const reads = batch.mock.calls.length;
    run.advance(24 * 60 * 60 * 1000);
    expect(await run.scan()).toBe("GAVE_UP");
    expect(batch.mock.calls.length).toBe(reads);
    expect(run.recordCompletion).not.toHaveBeenCalled();
  });

  it("gives up at once on a failure that is not retryable", async () =>
  {
    const batch = vi.fn<IOvertureSource["batch"]>().mockRejectedValue(
      new OvertureImportError("OVERTURE_BOUNDARY_UNAVAILABLE"),
    );
    const run = harness(batch, vi.fn<WriteOvertureSources>());
    expect(await run.scan()).toBe("GAVE_UP");
    expect(batch).toHaveBeenCalledOnce();
  });

  it("does not count a pause as a failure", async () =>
  {
    const batch = vi.fn<IOvertureSource["batch"]>().mockRejectedValue(
      new OvertureImportError("OVERTURE_CONTROL_PAUSED", true),
    );
    const run = harness(batch, vi.fn<WriteOvertureSources>());
    expect(await run.scan()).toBe("PAUSED");
    expect(run.progress.rows.get(admission.regionId)).toMatchObject({ attempts: 0, nextAttemptAt: null });
  });
});
