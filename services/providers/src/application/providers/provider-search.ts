import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import type { ICityLoadRequests } from "../../domain/repositories/provider/i-city-load-requests.ts";
import type { ILiveSearchShare } from "../../domain/repositories/provider/i-live-search-share.ts";
import type {
  IProviderHistoryRepository,
  ProviderCaseOwner,
  ProviderHistoryScope,
} from "../../domain/repositories/provider/i-provider-history-repository.ts";
import type {
  IProviderDiscoveryFilter,
  IProviderRepository,
} from "../../domain/repositories/provider/i-provider-repository.ts";
import {
  type ProviderSearchCriteria,
  ProviderSearchCriteriaSchema,
  type ProviderSearchLimits,
  ProviderSearchLimitsSchema,
  type ProviderSearchLocation,
  type ProviderSearchResult,
  ProviderSearchResultSchema,
  type ProviderSearchSignals,
} from "../../domain/repositories/provider/provider-operations.ts";
import {
  providerAnonymousBalance,
  providerCaseHistoryScore,
  providerContactSummary,
} from "../provider/provider-ranking.ts";
import type { LiveProviderSearchDependencies } from "./live-provider-search.ts";
import { liveProviderSearch } from "./live-provider-search.ts";
import {
  type LiveProviderSearchResult,
  ProviderDiscoveryEligibilityUnavailable,
} from "./provider-discovery-contract.ts";
import { type DiscoveredProvider, mergeProviderDiscovery } from "./provider-discovery-merge.ts";
import { providerSearchModelOutput } from "./provider-model-output.ts";
import type {
  WebProviderDiscovery,
  WebProviderDiscoveryResult,
  WebProviderDiscoveryStatus,
} from "./web-provider-discovery.ts";
import { webProviderWriteRequest, webRecordId } from "./web-provider-write.ts";

/** Who asks and for which Case: the history of their own Cases and their Group's rank the Providers. */
export interface ProviderSearchAudience
{
  readonly scope: ProviderHistoryScope;
  readonly requester: ProviderCaseOwner;
  readonly groupId: string | null;
  /**
   * The Groups the requester belongs to, as the platform last told. In a personal Case (no `groupId`) the history of
   * those Groups weighs too, as in Jarvix; in a Group's Case only that Group's does.
   */
  readonly requesterGroupIds?: readonly string[];
  /** The work this search is for: a Provider that refused that work is left out of it, and of no other. */
  readonly workReference?: string;
}

/**
 * The cities one search covers. The platform names the city and the neighborhood it narrows to, by
 * cities-of-world's ids, and says whether the person agreed to the neighboring cities; the service reads those from
 * the city, so no caller ever holds their ids.
 */
export interface ProviderSearchPlace
{
  readonly cityRegionId: string;
  readonly neighborhoodRegionId?: string;
  readonly includeNeighboringCities?: boolean;
}

export interface ProviderSearchRequest
{
  readonly operationId: string;
  readonly criteria: ProviderSearchCriteria;
  readonly place: ProviderSearchPlace;
  readonly limits: ProviderSearchLimits;
  readonly audience: ProviderSearchAudience;
  /** The instant, in epoch milliseconds, by which every source must have answered. */
  readonly deadline: number;
}

export interface ProviderSearchLogFields
{
  readonly operationId: string;
  readonly hits: number;
  readonly characters: number;
  /** Telephones the web pages wrote beyond the bound of each candidate. */
  readonly phonesCut: number;
}

export interface ProviderSearchLogger
{
  info(message: string, fields: ProviderSearchLogFields): void;
  /** A city load, the catalog or the live search count that could not be reached; the ids only, never the error's text. */
  warn(message: string, fields: CityLoadFailureFields): void;
}

export interface CityLoadFailureFields
{
  readonly operationId: string;
  readonly cityRegionId: string;
}

interface WebProvidersFound
{
  readonly status: WebProviderDiscoveryStatus;
  readonly candidates: readonly DiscoveredProvider[];
}

/** The merged result of the catalog, Places and the web pages that passed the same criteria. */
export interface ProviderSearchOutcome
{
  readonly result: ProviderSearchResult;
  /** Telephones the pages wrote beyond the bound of each candidate. */
  readonly phonesCut: number;
}

export type ProviderSearchModelOutput = ReturnType<typeof providerSearchModelOutput>;

/** What a search answers for a catalog that failed: nothing found there, and the source named as unavailable. */
function catalogUnavailable(location: ProviderSearchLocation): ProviderSearchResult
{
  return {
    ...ProviderSearchResultSchema.parse({
      status: "COMPLETE",
      location,
      hits: [],
      reason: null,
      sources: [{ source: "CATALOG", status: "UNAVAILABLE" }],
    }),
    hits: [],
  };
}

/** What a search that was refused its place of the month answers for the live sources: the catalog speaks alone. */
const shareRefusedLive: LiveProviderSearchResult = {
  candidates: [],
  sources: [{ source: "GOOGLE_PLACES", status: "QUOTA_EXHAUSTED" }],
};
const shareRefusedWeb: WebProviderDiscoveryResult = {
  status: "QUOTA_EXHAUSTED",
  candidates: [],
  phonesCut: 0,
};

export interface ProviderSearchDependencies
{
  readonly providers: Pick<IProviderRepository, "search"> & IProviderDiscoveryFilter;
  readonly cities: ICities;
  /** Asked, without waiting, to start the load of the city a search landed on. */
  readonly cityLoads: ICityLoadRequests;
  readonly history: IProviderHistoryRepository;
  readonly live: LiveProviderSearchDependencies;
  readonly web: Pick<WebProviderDiscovery, "read">;
  /** Whether this customer may use a place of the month's live searches; a refusal leaves the catalog alone. */
  readonly liveShare: ILiveSearchShare;
  readonly logger: ProviderSearchLogger;
}

/**
 * The cities of one search; a place cities does not know as a live city clarifies the location. The neighbors are read
 * only once the city is known: without a city, asking for them changes nothing.
 */
async function searchLocation(
  cities: ICities,
  place: ProviderSearchPlace,
): Promise<ProviderSearchLocation | "LOCATION_UNKNOWN">
{
  const ids = [
    place.cityRegionId,
    ...(place.neighborhoodRegionId === undefined ? [] : [place.neighborhoodRegionId]),
  ];
  const regions = await cities.readRegions(ids);
  const city = regions.find(({ id, kind, deleted }) =>
    id === place.cityRegionId && kind === "CITY" && !deleted
  );
  if (city === undefined) return "LOCATION_UNKNOWN";
  const neighborhood = place.neighborhoodRegionId === undefined
    ? undefined
    : regions.find(({ id, kind, deleted }) =>
      id === place.neighborhoodRegionId && kind === "NEIGHBORHOOD" && !deleted
    );
  // A neighborhood cities does not know as a live one does not stop the search: the city is searched.
  const neighboringCities = place.includeNeighboringCities === true
    ? (await cities.readNeighboringCities(city.id)).filter(({ id }) => id !== city.id).map((
      { id, name },
    ) => ({ regionId: id, city: name }))
    : undefined;
  const countryCode = city.countryCode !== null && /^[A-Z]{2}$/u.test(city.countryCode)
    ? city.countryCode
    : undefined;
  return {
    regionId: neighborhood?.id ?? city.id,
    ...(neighborhood === undefined ? {} : { cityRegionId: city.id, neighborhood: neighborhood.name }),
    city: city.name,
    ...(neighboringCities === undefined ? {} : { neighboringCities }),
    ...(countryCode === undefined ? {} : { countryCode }),
  };
}

/**
 * Catalog, Google Places and the history of the audience's Cases, merged into one result. The service names no Case
 * authority: the platform that calls it has already decided who may search and where.
 */
export class ProviderSearch
{
  constructor(private readonly dependencies: ProviderSearchDependencies)
  {}

  /** The result as the model reads it: compact, with no contact value; its size is logged per call. */
  async search(request: ProviderSearchRequest): Promise<ProviderSearchModelOutput>
  {
    const { result, phonesCut } = await this.execute(request);
    const output = providerSearchModelOutput(result);
    this.dependencies.logger.info("Provider search result", {
      operationId: request.operationId,
      hits: output.hits.length,
      characters: JSON.stringify(output).length,
      phonesCut,
    });
    return output;
  }

  /** A failure to count is a refusal: the live sources cost money, and the catalog answers either way. */
  private async admitLiveSearch(
    scope: ProviderHistoryScope,
    operationId: string,
    cityRegionId: string,
  ): Promise<boolean>
  {
    try
    {
      return await this.dependencies.liveShare.admit({
        platformId: scope.platformId,
        tenantId: scope.tenantId,
      })
        === "ADMITTED";
    }
    catch
    {
      this.dependencies.logger.warn("The live search count was unavailable during Provider search", {
        operationId,
        cityRegionId,
      });
      return false;
    }
  }

  async execute(request: ProviderSearchRequest): Promise<ProviderSearchOutcome>
  {
    const criteria = ProviderSearchCriteriaSchema.parse(request.criteria);
    const limits = ProviderSearchLimitsSchema.parse(request.limits);
    const remaining = (): number =>
    {
      const milliseconds = request.deadline - Date.now();
      if (milliseconds <= 0) throw new Error("Provider search deadline has expired");
      return milliseconds;
    };
    remaining();
    const location = await searchLocation(this.dependencies.cities, request.place);
    if (location === "LOCATION_UNKNOWN")
    {
      return {
        result: {
          ...ProviderSearchResultSchema.parse({
            status: "CLARIFICATION_REQUIRED",
            location: null,
            hits: [],
            reason: "LOCATION_UNKNOWN",
          }),
          hits: [],
        },
        phonesCut: 0,
      };
    }
    // Today's Jarvix does the same: a search that lands on a live city asks for its load and answers with what exists.
    const loadedCityId = location.cityRegionId ?? location.regionId;
    this.dependencies.cityLoads.request(loadedCityId).catch(() =>
    {
      this.dependencies.logger.warn("City load request was unavailable during Provider search", {
        operationId: request.operationId,
        cityRegionId: loadedCityId,
      });
    });
    const { audience } = request;
    const owners: readonly ProviderCaseOwner[] = [
      audience.requester,
      ...(audience.groupId === null ? [] : [{ kind: "GROUP" as const, id: audience.groupId }]),
    ];
    const [preferences, read] = await Promise.all([
      this.dependencies.history.preferences(audience.scope, owners),
      this.dependencies.history.read(
        audience.scope,
        audience.requester,
        audience.groupId,
        audience.workReference ?? null,
        audience.requesterGroupIds ?? [],
      ),
    ]);
    const providerIds = [...new Set([...read.contributions.keys(), ...read.anonymous.keys()])];
    const signals: ProviderSearchSignals = {
      history: providerIds.map((providerId) => ({
        providerId,
        order: providerCaseHistoryScore(read.contributions.get(providerId) ?? []),
        tiebreak: providerAnonymousBalance(read.anonymous.get(providerId)),
      })),
      preferredProviderIds: preferences.preferredProviderIds,
      avoidedProviderIds: [
        ...new Set([
          ...preferences.avoidedProviderIds,
          ...read.closedProviderIds,
          ...read.refusedProviderIds,
        ]),
      ],
    };
    // One place of the month for the live sources of this search, whichever of the two it reads: a customer that has
    // used its share, or a month with no place left, answers from the catalog only.
    const admitted = await this.admitLiveSearch(audience.scope, request.operationId, loadedCityId);
    const [catalog, live, web] = await Promise.all([
      // As Jarvix does: a catalog that fails does not stop the search; Places and the web go on, and the result says
      // the catalog was unavailable.
      this.dependencies.providers.search(criteria, location, limits, remaining(), signals).catch(
        (error: unknown): ProviderSearchResult =>
        {
          // A search whose time is spent has no answer to give, not a half one: only a catalog that failed in time is
          // told as unavailable.
          if (Date.now() >= request.deadline) throw error;
          this.dependencies.logger.warn("Provider catalog was unavailable during Provider search", {
            operationId: request.operationId,
            cityRegionId: loadedCityId,
          });
          return catalogUnavailable(location);
        },
      ),
      admitted
        ? liveProviderSearch(this.dependencies.live, {
          operationId: request.operationId,
          query: criteria.terms.join(" "),
          location,
          deadline: request.deadline,
          acceptSource: async (_source, candidates) =>
          {
            const eligible = await this.dependencies.providers.filterProviderDiscovery(
              candidates.map(({ provider }, index) => ({
                providerId: provider.providerId,
                source: "GOOGLE_PLACES" as const,
                index,
              })),
              criteria,
              location,
              signals,
              remaining(),
            ).catch((error: unknown) =>
            {
              throw new ProviderDiscoveryEligibilityUnavailable(error);
            });
            return eligible.map(({ index }) =>
            {
              const candidate = candidates[index];
              if (candidate === undefined)
              {
                throw new Error("Provider eligibility returned an unknown candidate");
              }
              return candidate;
            });
          },
        })
        : Promise.resolve(shareRefusedLive),
      admitted
        ? this.dependencies.web.read({
          query: `${criteria.terms.join(" ")} ${location.city}`,
          cities: [location.city, ...(location.neighboringCities ?? []).map(({ city }) => city)],
          deadline: request.deadline,
          caller: request.audience.scope,
          ...(location.countryCode === undefined ? {} : { countryCode: location.countryCode }),
        })
        : Promise.resolve(shareRefusedWeb),
    ]);
    const found = await this.webProviders(web, criteria, location, signals, remaining);
    const result = mergeProviderDiscovery(
      {
        ...catalog,
        sources: [
          ...(catalog.sources ?? [{ source: "CATALOG" as const, status: "COMPLETE" as const }]),
          ...live.sources,
          { source: "WEB_SEARCH" as const, status: found.status },
        ],
      },
      [...live.candidates, ...found.candidates],
      limits,
    );
    // A failed catalog with no hit is a failed read, never a COMPLETE empty result.
    if (
      result.hits.length === 0
      && catalog.sources?.some((source) => source.source === "CATALOG" && source.status === "UNAVAILABLE")
    )
    {
      throw new Error("All Provider search sources are unavailable");
    }
    // How each Provider answered earlier contacts goes with its hit for the model; a reply already scored its order.
    return {
      result: {
        ...result,
        hits: result.hits.map((hit) =>
        {
          const contactHistory = providerContactSummary(
            read.contributions.get(hit.provider.providerId) ?? [],
          );
          return contactHistory === undefined ? hit : { ...hit, contactHistory };
        }),
      },
      phonesCut: web.phonesCut,
    };
  }

  /**
   * The pages that state the Case's city become Providers of the catalog, written as Places' are and tested by the same
   * criteria, the same avoided Providers and the same coverage. A web source that cannot do so is unavailable, and the
   * search goes on without it.
   */
  private async webProviders(
    web: WebProviderDiscoveryResult,
    criteria: ProviderSearchCriteria,
    location: ProviderSearchLocation,
    signals: ProviderSearchSignals,
    remaining: () => number,
  ): Promise<WebProvidersFound>
  {
    const pages = web.candidates.flatMap((candidate) =>
      candidate.phones.map((phone) => ({
        url: candidate.url,
        phone,
        title: candidate.title,
        city: candidate.city,
        description: candidate.excerpt.trim() === "" ? candidate.title : candidate.excerpt,
        observedAt: new Date().toISOString(),
      }))
    );
    if (pages.length === 0) return { status: web.status, candidates: [] };
    try
    {
      const written = await this.dependencies.live.writer.write(
        pages.map(webProviderWriteRequest),
        { signal: AbortSignal.timeout(remaining()) },
      );
      const saved = pages.flatMap((page, index): DiscoveredProvider[] =>
      {
        const entry = written[index];
        if (entry === undefined || !("provider" in entry)) return [];
        return [{
          provider: entry.provider,
          evidence: { source: "WEB_SEARCH", sourceUrl: page.url, serviceDescription: page.description },
          sourceRecordId: webRecordId(page.url, page.phone),
        }];
      });
      const eligible = await this.dependencies.providers.filterProviderDiscovery(
        saved.map(({ provider, sourceRecordId }, index) => ({
          providerId: provider.providerId,
          source: "WEB_SEARCH" as const,
          sourceRecordId: sourceRecordId ?? "",
          index,
        })),
        criteria,
        location,
        signals,
        remaining(),
      );
      return {
        status: web.status,
        candidates: eligible.flatMap(({ index }) =>
        {
          const candidate = saved[index];
          return candidate === undefined ? [] : [candidate];
        }),
      };
    }
    catch
    {
      return { status: "UNAVAILABLE", candidates: [] };
    }
  }
}
