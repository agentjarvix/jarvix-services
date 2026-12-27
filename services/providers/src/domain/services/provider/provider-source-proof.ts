import { createHash } from "node:crypto";
import type { ProviderOrigin, ProviderSource } from "../../entities/provider/provider-facts.ts";
import type { Provider } from "../../entities/provider/provider.ts";

/** Stable facts for one origin; observation times do not change its semantic proof. */
export function providerSourceProjectionHash(provider: Provider, source: ProviderSource): string
{
  const same = (origin: ProviderOrigin): boolean =>
    origin.system === source.system && origin.recordId === source.recordId;
  const communityRecommendations = (provider.communityRecommendations ?? []).filter((fact) =>
    same(fact.origin)
  );
  const projection = {
    source: {
      system: source.system,
      recordId: source.recordId,
      sourceRelease: source.sourceRelease,
      presence: source.presence,
      contentHash: source.contentHash,
      producerVersion: source.producerVersion,
    },
    names: (provider.names ?? []).filter((fact) => same(fact.origin)),
    descriptions: (provider.descriptions ?? []).filter((fact) => same(fact.origin)),
    classifications: (provider.classifications ?? []).filter((fact) => same(fact.origin)),
    services: (provider.services ?? []).filter((fact) => same(fact.origin)),
    contactCandidates: (provider.contactCandidates ?? []).filter((fact) => same(fact.origin)),
    links: (provider.links ?? []).filter((fact) => same(fact.origin)),
    locations: (provider.locations ?? []).filter((fact) => same(fact.origin)),
    serviceAreas: (provider.serviceAreas ?? []).filter((fact) => same(fact.origin)),
    operatingStatuses: (provider.operatingStatuses ?? []).filter((fact) => same(fact.origin)),
    operatingHours: (provider.operatingHours ?? []).filter((fact) => same(fact.origin)),
    ...(communityRecommendations.length === 0 ? {} : { communityRecommendations }),
  };
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}
