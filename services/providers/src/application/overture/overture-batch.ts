import { OvertureImportError } from "@agentjarvix/sdk/overture";
import type { Logger } from "pino";
import { z } from "zod";
import { ProviderStorageError } from "../../domain/exceptions/provider/provider-storage-error.ts";
import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import { type IProviderRepository } from "../../domain/repositories/provider/i-provider-repository.ts";
import { maximumProviderWriteGroupSize } from "../../domain/repositories/provider/provider-operations.ts";
import {
  OvertureRegionalAdmissionSchema,
  type OvertureSettings,
} from "../configurations/overture-configuration.ts";
import {
  ProviderSourceRefusalResultSchema,
  ProviderSourceRequestSchema,
} from "../providers/provider-write-contract.ts";
import {
  overtureContribution,
  unchangedOvertureContribution,
  type WriteOvertureSources,
} from "./overture-provider-output.ts";
import { type IOvertureSource, OvertureCursorSchema } from "./overture-source-contract.ts";

export const OvertureBatchInputSchema = z.strictObject({
  operationId: z.string().min(1),
  admission: OvertureRegionalAdmissionSchema,
  cursor: OvertureCursorSchema,
});

export const ConfirmedOvertureBatchSchema = z.strictObject({
  nextCursor: OvertureCursorSchema.nullable(),
  scanned: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  /** How many Provider sources this attempt wrote; a retry after a partial write submits only what is left. */
  submitted: z.int().nonnegative(),
  refusals: z.array(ProviderSourceRefusalResultSchema).readonly(),
});

export type OvertureBatchInput = z.output<typeof OvertureBatchInputSchema>;
export type ConfirmedOvertureBatch = z.output<typeof ConfirmedOvertureBatchSchema>;
export type ReadOvertureBatchSettings = (
  input: OvertureBatchInput,
  signal: AbortSignal,
) => Promise<OvertureSettings>;
export type ProcessOvertureBatch = (
  input: OvertureBatchInput,
  signal: AbortSignal,
) => Promise<ConfirmedOvertureBatch>;

/**
 * Read, classify, skip and write one bounded batch of a frozen city input. The batch is not retained anywhere: a
 * retry reads the same rows again, skips what an earlier attempt already wrote and writes the rest, because the
 * merge is idempotent per source.
 */
export function createOvertureBatchProcessor(
  source: Pick<IOvertureSource, "batch">,
  providers: Pick<IProviderRepository, "findByIdentifiers">,
  settings: ReadOvertureBatchSettings,
  write: WriteOvertureSources,
  logger: Logger,
  cities: Pick<ICities, "classifyPoints">,
): ProcessOvertureBatch
{
  return async (input, signal) =>
  {
    const limits = await settings(input, signal);
    const count = Math.min(limits.scanBatchSize, limits.writeBatchSize, maximumProviderWriteGroupSize);
    const readStarted = performance.now();
    const batch = await source.batch(
      input.admission.publication.assets,
      input.cursor,
      count,
      input.admission.boundary,
      null,
      signal,
    );
    signal.throwIfAborted();
    const readMilliseconds = Math.round(performance.now() - readStarted);
    const classifyStarted = performance.now();
    const [classification] = await cities.classifyPoints([{
      regionId: input.admission.regionId,
      revision: input.admission.boundaryRevision,
      points: batch.places.map((place) => place.position),
    }]);
    const classified = classification?.inside ?? null;
    signal.throwIfAborted();
    if (classified === null || classified.length !== batch.places.length)
    {
      throw new OvertureImportError("OVERTURE_BOUNDARY_UNAVAILABLE");
    }
    const classifyMilliseconds = Math.round(performance.now() - classifyStarted);
    const skipStarted = performance.now();
    const candidates = batch.places.filter((_place, index) => classified[index] === true);
    const requests: z.output<typeof ProviderSourceRequestSchema>[] = [];
    let skipped = 0;
    const identifiers = candidates.map((place) => ({ system: "GERS", value: place.id }));
    const retainedProviders = candidates.length === 0 ? [] : await providers.findByIdentifiers(identifiers);
    signal.throwIfAborted();
    if (retainedProviders.length !== candidates.length)
    {
      throw new ProviderStorageError("Provider identifier lookup is incomplete", true);
    }
    for (const [index, place] of candidates.entries())
    {
      const identifier = identifiers[index];
      const retained = retainedProviders[index];
      if (identifier === undefined || retained === undefined)
      {
        throw new Error("Candidate lookup is misaligned");
      }
      const contribution = overtureContribution(
        place,
        input.admission.regionId,
        input.admission.boundary,
        input.admission.publication.taxonomy,
        input.admission.publication.release,
        input.admission.observedAt,
      );
      if (retained === null && (place.confidence === 0 || place.operatingStatus === "permanently_closed"))
      {
        skipped++;
        continue;
      }
      if (unchangedOvertureContribution(retained, contribution))
      {
        skipped++;
        continue;
      }
      requests.push(
        ProviderSourceRequestSchema.parse({
          requestId: `${input.operationId}:${place.id}`,
          identifier,
          contribution,
        }),
      );
    }
    logger.info({
      event: "overture_batch_prepared",
      regionId: input.admission.regionId,
      scanned: batch.scanned,
      places: batch.places.length,
      candidates: candidates.length,
      skipped,
      requests: requests.length,
      readMilliseconds,
      classifyMilliseconds,
      skipMilliseconds: Math.round(performance.now() - skipStarted),
    });
    const refusals: z.output<typeof ProviderSourceRefusalResultSchema>[] = [];
    if (requests.length > 0)
    {
      // The control is read again before writing, so a pause stops a batch that was read before it.
      await settings(input, signal);
      const writeStarted = performance.now();
      const results = await write(requests, signal, input.admission.regionId);
      signal.throwIfAborted();
      if (results.length !== requests.length)
      {
        throw new ProviderStorageError("Overture batch is not confirmed", true);
      }
      for (const result of results)
      {
        if ("refusal" in result) refusals.push(result.refusal);
      }
      logger.info({
        event: "overture_batch_published",
        regionId: input.admission.regionId,
        submitted: requests.length,
        refused: refusals.length,
        writeMilliseconds: Math.round(performance.now() - writeStarted),
      });
    }
    return {
      nextCursor: batch.cursor,
      scanned: batch.scanned,
      skipped,
      submitted: requests.length,
      refusals,
    };
  };
}
