import { OvertureImportError } from "@agentjarvix/sdk/overture";
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import { z } from "zod";
import {
  ProviderClassificationSchema,
  ProviderContactCandidateSchema,
  ProviderLinkSchema,
  ProviderLocationSchema,
  ProviderNameSchema,
  ProviderOperatingStatusSchema,
  type ProviderOrigin,
  type ProviderSource,
  type ProviderSourceContribution,
} from "../../domain/entities/provider/provider-facts.ts";
import { type Provider } from "../../domain/entities/provider/provider.ts";
import { type IProviderRepository } from "../../domain/repositories/provider/i-provider-repository.ts";
import { ProviderResultDigest } from "../../domain/services/provider/provider-result-digest.ts";
import {
  type OvertureAdmission,
  overtureProducerVersion,
  type OvertureSettings,
} from "../configurations/overture-configuration.ts";
import { PipelineCompletion } from "../pipelines/pipeline-completion-contract.ts";
import {
  compareSourceRefusals,
  type ProviderSourceRequest,
  type ProviderSourceResult,
} from "../providers/provider-write-contract.ts";
import {
  insideOvertureBoundary,
  normalizeOvertureLocality,
  OvertureMappingService,
} from "./overture-mapping.ts";
import {
  type OvertureBoundary,
  type OverturePlace,
  type OvertureTaxonomy,
} from "./overture-source-contract.ts";

export type WriteOvertureSources = (
  requests: readonly ProviderSourceRequest[],
  signal: AbortSignal,
  regionId?: string,
) => Promise<readonly ProviderSourceResult[]>;

export type ReadOvertureOutputSettings = () => Promise<OvertureSettings | null>;

export const OvertureWriteProgressSchema = z.strictObject({
  previous: PipelineCompletion.schema.nullable(),
  sourceRefusals: PipelineCompletion.schema.shape.sourceRefusals,
});

export type OvertureWriteProgress = z.output<typeof OvertureWriteProgressSchema>;

export const OvertureVerificationSchema = z.strictObject({
  recordCount: PipelineCompletion.schema.shape.recordCount,
  resultDigest: PipelineCompletion.schema.shape.resultDigest,
  outdated: z.union([z.literal(true), z.literal(false)]),
  unstable: z.union([z.literal(true), z.literal(false)]),
});

export type OvertureVerification = z.output<typeof OvertureVerificationSchema>;

function hash(value: unknown): string
{
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function originFacts(provider: Provider, source: ProviderSource): ProviderSourceContribution
{
  const same = (origin: ProviderOrigin): boolean =>
    origin.system === source.system && origin.recordId === source.recordId;
  return {
    sources: [source],
    names: provider.names?.filter((fact) => same(fact.origin)),
    classifications: provider.classifications?.filter((fact) => same(fact.origin)),
    contactCandidates: provider.contactCandidates?.filter((fact) => same(fact.origin)),
    links: provider.links?.filter((fact) => same(fact.origin)),
    locations: provider.locations?.filter((fact) => same(fact.origin)),
    operatingStatuses: provider.operatingStatuses?.filter((fact) => same(fact.origin)),
  };
}

function factsHash(contribution: ProviderSourceContribution): string
{
  return hash({
    names: (contribution.names ?? []).map((value) => ProviderNameSchema.parse(value)),
    classifications: (contribution.classifications ?? []).map((value) =>
      ProviderClassificationSchema.parse(value)
    ),
    contactCandidates: (contribution.contactCandidates ?? []).map((value) =>
      ProviderContactCandidateSchema.parse(value)
    ),
    links: (contribution.links ?? []).map((value) => ProviderLinkSchema.parse(value)),
    locations: (contribution.locations ?? []).map((value) => ProviderLocationSchema.parse(value)),
    operatingStatuses: (contribution.operatingStatuses ?? []).map((value) =>
      ProviderOperatingStatusSchema.parse(value)
    ),
  });
}

export function overtureContribution(
  place: OverturePlace,
  regionId: string | null,
  boundary: Pick<OvertureBoundary, "municipalityCode" | "countryCode">,
  taxonomy: OvertureTaxonomy,
  release: string,
  observedAt: string,
): ProviderSourceContribution
{
  const source: ProviderSource = {
    system: "OVERTURE",
    recordId: place.id,
    sourceRelease: release,
    producerVersion: overtureProducerVersion,
    observedAt,
    assessedAt: observedAt,
    presence: "PRESENT",
    contentHash: place.contentHash,
  };
  const mapped = new OvertureMappingService().contribution(place, regionId, boundary, taxonomy, source);
  return { ...mapped, sources: [{ ...source, contentHash: factsHash(mapped) }] };
}

/** Compare the retained source itself before asking the canonical writer to resolve identity. */
export function unchangedOvertureContribution(
  provider: Provider | null,
  contribution: ProviderSourceContribution,
): boolean
{
  const incoming = contribution.sources[0];
  if (
    provider === null || incoming === undefined || incoming.system !== "OVERTURE"
    || incoming.contentHash === undefined
  )
  {
    return false;
  }
  const retained = provider.sources.find((source) =>
    source.system === incoming.system && source.recordId === incoming.recordId
  );
  if (retained === undefined || retained.contentHash === undefined) return false;
  return retained.producerVersion === incoming.producerVersion
    && retained.contentHash === incoming.contentHash
    && factsHash(originFacts(provider, retained)) === retained.contentHash;
}

/** Maps Overture source facts to canonical writes and verifies a complete fresh result view. */
export class OvertureProviderOutput
{
  constructor(
    private readonly providers: IProviderRepository,
    private readonly write: WriteOvertureSources,
    private readonly currentSettings: ReadOvertureOutputSettings,
    private readonly signal: AbortSignal,
    private readonly logger: Logger,
  )
  {}

  contribution(admission: OvertureAdmission, place: OverturePlace): ProviderSourceContribution
  {
    const regions = admission.regionBoundaries.filter((region) =>
      insideOvertureBoundary(place, region.boundary)
      && (admission.parameters.categoryRoots === null
        || place.addresses.every((address) =>
          (address.country === null || address.country === (region.boundary.countryCode ?? "BR"))
          && (address.locality === null
            || normalizeOvertureLocality(address.locality)
              === normalizeOvertureLocality(region.boundary.city))
        ))
    );
    const resolved = regions.length === 1 ? regions[0] : undefined;
    return overtureContribution(
      place,
      resolved?.regionId ?? null,
      resolved?.boundary ?? admission.boundary,
      admission.publication.taxonomy,
      admission.publication.release,
      admission.observedAt,
    );
  }

  request(operationId: string, contribution: ProviderSourceContribution): ProviderSourceRequest
  {
    const source = contribution.sources[0];
    if (source === undefined) throw new OvertureImportError("OVERTURE_SOURCE_MISSING");
    return {
      requestId: `${operationId}:${source.recordId}:${source.presence}`,
      identifier: { system: "GERS", value: source.recordId },
      contribution,
    };
  }

  async writeGroup(
    operationId: string,
    requests: readonly ProviderSourceRequest[],
    progress: OvertureWriteProgress,
  ): Promise<OvertureWriteProgress>
  {
    const sourceRefusals = [...progress.sourceRefusals];
    const included = requests.filter((request) =>
      !sourceRefusals.some((refusal) =>
        refusal.identifier.system === request.identifier.system
        && refusal.identifier.value === request.identifier.value
      )
    );
    if (included.length > 0)
    {
      await this.settings();
      const results = await this.write(
        included,
        this.signal,
      );
      this.signal.throwIfAborted();
      if (results.length !== included.length)
      {
        throw new OvertureImportError("OVERTURE_WRITE_GROUP_INCOMPLETE");
      }
      for (const [index, request] of included.entries())
      {
        const result = results[index];
        if (result === undefined) throw new OvertureImportError("OVERTURE_WRITE_GROUP_INCOMPLETE");
        if ("refusal" in result)
        {
          sourceRefusals.push(result.refusal);
          this.logger.info({
            event: "provider_source_refused",
            operationId,
            sourceId: request.identifier.value,
            reason: result.refusal.reason,
          });
        }
        else
        {
          this.logger.info({
            event: "overture_provider_written",
            operationId,
            providerId: result.provider.providerId,
            sourceId: request.identifier.value,
          });
        }
      }
    }
    sourceRefusals.sort(compareSourceRefusals);
    return OvertureWriteProgressSchema.parse({ ...progress, sourceRefusals });
  }

  async verify(
    admission: OvertureAdmission,
    sourceRefusals: PipelineCompletion["sourceRefusals"],
  ): Promise<OvertureVerification>
  {
    let outdated = false;
    await this.settings();
    const view = await this.providers.openSourceView("PROVIDER_ID");
    const digest = new ProviderResultDigest();
    let recordCount = 0;
    let cursor: string | null = null;
    let unstable = false;
    try
    {
      for (;;)
      {
        const settings = await this.settings();
        const page = await this.providers.sourcePage("OVERTURE", view, cursor, settings.writeBatchSize);
        this.signal.throwIfAborted();
        unstable ||= page.contextRestored;
        const pairs: (readonly [string, string])[] = [];
        for (const provider of page.providers)
        {
          for (const source of provider.sources.filter((entry) => entry.system === "OVERTURE"))
          {
            if (
              sourceRefusals.some((refusal) =>
                refusal.identifier.system === "GERS" && refusal.identifier.value === source.recordId
              )
            ) continue;
            const identifiers = provider.identifiers?.filter((identifier) =>
              identifier.system === "GERS" && identifier.value === source.recordId
            );
            outdated ||= identifiers?.length !== 1;
            const facts = originFacts(provider, source);
            outdated ||= source.contentHash !== factsHash(facts);
            if (!facts.locations?.some((location) => location.regionId === admission.regionId)) continue;
            pairs.push([
              `${source.recordId}:${provider.providerId}`,
              hash({
                ...facts,
                sources: [{
                  system: source.system,
                  recordId: source.recordId,
                  sourceRelease: source.sourceRelease,
                  contentHash: source.contentHash,
                  producerVersion: source.producerVersion,
                }],
              }),
            ]);
          }
        }
        for (const pair of pairs.sort((first, second) => first[0].localeCompare(second[0])))
        {
          recordCount++;
          digest.add(pair[0], pair[1]);
        }
        if (page.cursor === null) break;
        cursor = page.cursor;
      }
    }
    finally
    {
      await this.providers.closeSourceView(view);
    }
    this.signal.throwIfAborted();
    return { recordCount: String(recordCount), resultDigest: digest.value(), outdated, unstable };
  }

  private async settings(): Promise<OvertureSettings>
  {
    this.signal.throwIfAborted();
    const settings = await this.currentSettings();
    this.signal.throwIfAborted();
    if (settings === null) throw new OvertureImportError("OVERTURE_CONTROL_PAUSED", true);
    return settings;
  }
}
