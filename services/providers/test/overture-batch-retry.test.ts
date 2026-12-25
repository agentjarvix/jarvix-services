import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OvertureSettings } from "../src/application/configurations/overture-configuration.ts";
import {
  createOvertureBatchProcessor,
  type OvertureBatchInput,
} from "../src/application/overture/overture-batch.ts";
import {
  overtureContribution,
  type WriteOvertureSources,
} from "../src/application/overture/overture-provider-output.ts";
import { createOvertureRegionalScanWorkflow } from "../src/application/overture/overture-regional-scan-workflow.ts";
import { retryOvertureOperation } from "../src/application/overture/overture-retry.ts";
import {
  type IOvertureSource,
  type OverturePlace,
} from "../src/application/overture/overture-source-contract.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import { ProviderStorageError } from "../src/domain/exceptions/provider/provider-storage-error.ts";
import type { CityPointsRequest } from "../src/domain/repositories/cities/i-cities.ts";
import { crashAdmission } from "./support/overture-regional-crash-fixture.ts";
import { providerLookup } from "./support/provider-lookup.ts";

const logger = pino({ enabled: false });
const classification = {
  classifyPoints: (requests: readonly CityPointsRequest[]) =>
    Promise.resolve(
      requests.map((request) => ({ regionId: request.regionId, inside: request.points.map(() => true) })),
    ),
};
const input: OvertureBatchInput = {
  operationId: "retry-operation",
  admission: crashAdmission,
  cursor: { asset: 0, row: 0 },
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

afterEach(() => vi.useRealTimers());

describe("one Overture stage retried inside its step", () =>
{
  it("writes only what a partial write left, from the same read of the batch", async () =>
  {
    vi.useFakeTimers();
    const first = place("gers-first", "+12025550123");
    const second = place("gers-second", "+12025550124");
    const written = new Set<string>();
    const retained = (id: string): Provider =>
      Provider.fromSource(
        overtureContribution(
          id === first.id ? first : second,
          crashAdmission.regionId,
          crashAdmission.boundary,
          crashAdmission.publication.taxonomy,
          crashAdmission.publication.release,
          crashAdmission.observedAt,
        ),
        { system: "GERS", value: id },
        "019b0000-0000-7000-8000-000000000003",
        crashAdmission.observedAt,
      );
    const source = {
      batch: vi.fn().mockResolvedValue({ places: [first, second], cursor: null, scanned: 2 }),
    };
    const providers = {
      ...providerLookup((identifier) => written.has(identifier.value) ? retained(identifier.value) : null),
    };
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
    const process = createOvertureBatchProcessor(
      source,
      providers,
      () => Promise.resolve(new OvertureSettings(60, 2, 2, null, null)),
      write,
      logger,
      classification,
    );
    const controller = new AbortController();
    const pending = retryOvertureOperation(
      () => process(input, controller.signal),
      { stage: "test", runId: "run", input, logger },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(40000);
    const confirmed = await pending;
    expect(source.batch).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0]?.[0].map((request) => request.identifier.value)).toEqual([
      first.id,
      second.id,
    ]);
    expect(write.mock.calls[1]?.[0].map((request) => request.identifier.value)).toEqual([second.id]);
    expect(confirmed).toMatchObject({ scanned: 2, skipped: 1, submitted: 1 });
  });

  it("ends a backoff wait when the run is aborted", async () =>
  {
    vi.useFakeTimers();
    const controller = new AbortController();
    const operation = vi.fn<() => Promise<never>>().mockRejectedValue(new ProviderStorageError("down", true));
    const pending = retryOvertureOperation(
      operation,
      { stage: "test", runId: "run", input, logger },
      controller.signal,
    );
    const outcome = pending.then(() => "resolved", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(new Error("shutdown"));
    expect(await outcome).toEqual(new Error("shutdown"));
    expect(vi.getTimerCount()).toBe(0);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("waits one second per attempt while the control is paused and does not spend the window on it", async () =>
  {
    vi.useFakeTimers();
    const controller = new AbortController();
    let attempts = 0;
    const operation = vi.fn<() => Promise<string>>().mockImplementation(() =>
    {
      attempts++;
      return attempts <= 3
        ? Promise.reject(new OvertureImportError("OVERTURE_CONTROL_PAUSED", true))
        : Promise.resolve("done");
    });
    const pending = retryOvertureOperation(
      operation,
      { stage: "test", runId: "run", input, logger },
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(2999);
    expect(operation).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe("done");
    expect(operation).toHaveBeenCalledTimes(4);
  });

  it("gives up with OVERTURE_RECOVERY_EXPIRED once a retryable failure outlasts the 12 hour window", async () =>
  {
    vi.useFakeTimers();
    const controller = new AbortController();
    const operation = vi.fn<() => Promise<never>>().mockRejectedValue(
      new OvertureImportError("OVERTURE_SOURCE_UNAVAILABLE", true),
    );
    const outcome = retryOvertureOperation(
      operation,
      { stage: "test", runId: "run", input, logger },
      controller.signal,
    )
      .then(() => "resolved", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(13 * 60 * 60 * 1000);
    const error = await outcome;
    expect(error).toMatchObject({ code: "OVERTURE_RECOVERY_EXPIRED" });
    expect(error instanceof Error ? error.cause : undefined).toMatchObject({
      code: "OVERTURE_SOURCE_UNAVAILABLE",
    });
  });

  it("does not retry a failure that is not retryable", async () =>
  {
    const controller = new AbortController();
    const operation = vi.fn<() => Promise<never>>().mockRejectedValue(
      new OvertureImportError("OVERTURE_BOUNDARY_UNAVAILABLE"),
    );
    await expect(
      retryOvertureOperation(operation, { stage: "test", runId: "run", input, logger }, controller.signal),
    ).rejects.toMatchObject({ code: "OVERTURE_BOUNDARY_UNAVAILABLE" });
    expect(operation).toHaveBeenCalledTimes(1);
  });
});

describe("the scan snapshot", () =>
{
  it("holds the cursor and counts of a 500 row batch but none of its rows", async () =>
  {
    const rows = 500;
    let calls = 0;
    const batch: IOvertureSource["batch"] = (_assets, cursor) =>
    {
      calls++;
      return Promise.resolve({
        places: Array.from(
          { length: rows },
          (_value, index) => place(`gers-row-${String(cursor.row + index)}`, "+12025550123"),
        ),
        cursor: calls >= 3 ? null : { asset: 0, row: cursor.row + rows },
        scanned: rows,
      });
    };
    const workflow = createOvertureRegionalScanWorkflow(
      createOvertureBatchProcessor(
        { batch },
        providerLookup(() => null),
        () => Promise.resolve(new OvertureSettings(60, rows, rows, null, null)),
        (requests) => Promise.resolve(refusals(requests)),
        logger,
        classification,
      ),
      logger,
    );
    const storage = new InMemoryStore({ id: "overture-snapshot" });
    const mastra = new Mastra({ storage, workflows: { workflow }, logger: false });
    const store = await storage.getStore("workflows");
    if (store === undefined) throw new Error("Workflow storage required");
    const persist = store.persistWorkflowSnapshot.bind(store);
    const sizes: number[] = [];
    const rowsInSnapshot: boolean[] = [];
    vi.spyOn(store, "persistWorkflowSnapshot").mockImplementation((args) =>
    {
      const text = JSON.stringify(args);
      sizes.push(text.length);
      rowsInSnapshot.push(text.includes("gers-row-") || text.includes("requestId"));
      return persist(args);
    });
    try
    {
      const result = await (await workflow.createRun()).start({
        inputData: {
          operationId: input.operationId,
          admission: {
            ...crashAdmission,
            loadProfile: {
              catalogUrl: "https://example.invalid/catalog",
              intervalSeconds: 60,
              scanBatchSize: rows,
              writeBatchSize: rows,
              writeBatchGapMs: 0,
            },
          },
        },
      });
      expect(result.status).toBe("success");
      if (result.status !== "success") throw new Error("Expected a confirmed scan");
      expect(result.result).toMatchObject({
        cursor: null,
        scanned: 3 * rows,
        submitted: 3 * rows,
        refused: 3 * rows,
      });
      expect(sizes.length).toBeGreaterThan(0);
      expect(rowsInSnapshot.some(Boolean)).toBe(false);
      // Three iterations persist a handful of snapshots, each a few copies of the city input and no rows.
      expect(sizes.length).toBeLessThanOrEqual(3 * 4 + 4);
      expect(Math.max(...sizes)).toBeLessThan(JSON.stringify(crashAdmission).length * 8);
    }
    finally
    {
      await mastra.shutdown();
    }
  });
});
