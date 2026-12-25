import type { ICities } from "../../domain/repositories/cities/i-cities.ts";
import type { ICityLoadRequests } from "../../domain/repositories/provider/i-city-load-requests.ts";
import type {
  IProviderHistoryRepository,
  ProviderCaseOwner,
  ProviderHistoryScope,
} from "../../domain/repositories/provider/i-provider-history-repository.ts";
import type {
  IProviderDiscoveryFilter,
  IProviderRepository,
} from "../../domain/repositories/provider/i-provider-repository.ts";
import type { IWebCandidates } from "../../domain/repositories/provider/i-web-candidates.ts";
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
import { ProviderDiscoveryEligibilityUnavailable } from "./provider-discovery-contract.ts";
import { mergeProviderDiscovery } from "./provider-discovery-merge.ts";
import { providerSearchModelOutput } from "./provider-model-output.ts";
import type { PromotableWebCandidate, WebProviderDiscovery } from "./web-provider-discovery.ts";

/** Who asks and for which Case: the history of their own Cases and their Group's rank the Providers. */
export interface ProviderSearchAudience
{
  readonly scope: ProviderHistoryScope;
  readonly requester: ProviderCaseOwner;
  readonly groupId: string | null;
  /**
   * The Groups the requester belongs to, as the application last told. In a personal Case (no `groupId`) the history of
   * those Groups weighs too, as in Jarvix; in a Group's Case only that Group's does.
   */
  readonly requesterGroupIds?: readonly string[];
  /** The work this search is for: a Provider that refused that work is left out of it, and of no other. */
  readonly workReference?: string;
}

/**
 * The cities one search covers, by cities-of-world's ids. The application names them: the city, the neighborhood it
 * narrows to, and the neighboring cities the person agreed to. Neighboring cities are given only after that agreement.
 */
export interface ProviderSearchPlace
{
  readonly cityRegionId: string;
  readonly neighborhoodRegionId?: string;
  readonly neighboringCityRegionIds?: readonly string[];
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
  /** A city load or the catalog that could not be reached; the ids only, never the error's text. */
  warn(message: string, fields: CityLoadFailureFields): void;
}

export interface CityLoadFailureFields
{
  readonly operationId: string;
  readonly cityRegionId: string;
}

/** The merged result and the web pages that wrote a telephone, which the caller reads and decides on. */
export interface ProviderSearchOutcome
{
  readonly result: ProviderSearchResult;
  readonly webCandidates: readonly PromotableWebCandidate[];
  /** Telephones the pages wrote beyond the bound of each candidate. */
  readonly phonesCut: number;
}

export interface ProviderSearchWebOutput
{
  readonly webCandidates: readonly PromotableWebCandidate[];
}

export type ProviderSearchModelOutput =
  & ReturnType<typeof providerSearchModelOutput>
  & ProviderSearchWebOutput;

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

export interface ProviderSearchDependencies
{
  readonly providers: Pick<IProviderRepository, "search"> & IProviderDiscoveryFilter;
  readonly cities: ICities;
  /** Asked, without waiting, to start the load of the city a search landed on. */
  readonly cityLoads: ICityLoadRequests;
  readonly history: IProviderHistoryRepository;
  readonly live: LiveProviderSearchDependencies;
  readonly web: Pick<WebProviderDiscovery, "read">;
  readonly webCandidates: IWebCandidates;
  readonly logger: ProviderSearchLogger;
}

/** The cities of one search, read in one call; a place cities does not know as a live city clarifies the location. */
async function searchLocation(
  cities: ICities,
  place: ProviderSearchPlace,
): Promise<ProviderSearchLocation | "LOCATION_UNKNOWN">
{
  const ids = [
    place.cityRegionId,
    ...(place.neighborhoodRegionId === undefined ? [] : [place.neighborhoodRegionId]),
    ...(place.neighboringCityRegionIds ?? []),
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
  const neighboringCities = place.neighboringCityRegionIds === undefined
    ? undefined
    : regions.filter(({ id, kind, deleted }) =>
      place.neighboringCityRegionIds?.includes(id) === true && kind === "CITY" && !deleted && id !== city.id
    ).map(({ id, name }) => ({ regionId: id, city: name }));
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
 * authority: the application that calls it has already decided who may search and where.
 */
export class ProviderSearch
{
  constructor(private readonly dependencies: ProviderSearchDependencies)
  {}

  /** The result as the model reads it: compact, with no contact value; its size is logged per call. */
  async search(request: ProviderSearchRequest): Promise<ProviderSearchModelOutput>
  {
    const { result, webCandidates, phonesCut } = await this.execute(request);
    const output = { ...providerSearchModelOutput(result), webCandidates };
    this.dependencies.logger.info("Provider search result", {
      operationId: request.operationId,
      hits: output.hits.length,
      characters: JSON.stringify(output).length,
      phonesCut,
    });
    return output;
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
        webCandidates: [],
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
      liveProviderSearch(this.dependencies.live, {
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
      }),
      this.dependencies.web.read({
        query: `${criteria.terms.join(" ")} ${location.city}`,
        deadline: request.deadline,
        ...(location.countryCode === undefined ? {} : { countryCode: location.countryCode }),
      }),
    ]);
    const result = mergeProviderDiscovery(
      {
        ...catalog,
        sources: [
          ...(catalog.sources ?? [{ source: "CATALOG" as const, status: "COMPLETE" as const }]),
          ...live.sources,
          { source: "WEB_SEARCH" as const, status: web.status },
        ],
      },
      live.candidates,
      limits,
    );
    // How each Provider answered earlier contacts goes with its hit for the model; a reply already scored its order.
    // Each page and telephone is kept under an id: the run promotes a page by that id alone.
    const pages = web.candidates.flatMap((candidate) =>
      candidate.phones.map((phone) => ({ candidate, phone }))
    );
    const ids = await this.dependencies.webCandidates.keep(
      audience.scope,
      pages.map(({ candidate, phone }) => ({
        url: candidate.url,
        phone,
        title: candidate.title,
        excerpt: candidate.excerpt,
      })),
    );
    // A failed catalog with no hit and no web page is a failed read, never a COMPLETE empty result.
    if (
      result.hits.length === 0 && pages.length === 0
      && catalog.sources?.some((source) => source.source === "CATALOG" && source.status === "UNAVAILABLE")
    )
    {
      throw new Error("All Provider search sources are unavailable");
    }
    const webCandidates = pages.map(({ candidate, phone }, index): PromotableWebCandidate =>
    {
      const id = ids[index];
      if (id === undefined) throw new Error("Web candidate was not kept");
      return {
        id,
        title: candidate.title,
        url: candidate.url,
        site: candidate.site,
        phone,
        excerpt: candidate.excerpt,
      };
    });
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
      webCandidates,
      phonesCut: web.phonesCut,
    };
  }
}
