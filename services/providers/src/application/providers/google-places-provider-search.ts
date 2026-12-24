import { Provider } from "../../domain/entities/provider/provider.ts";
import type { CityPoint, CityPointsRequest, ICities } from "../../domain/repositories/cities/i-cities.ts";
import {
  type GooglePlaceSearchResult,
  GooglePlacesTextQuerySchema,
  type IGooglePlaces,
} from "../../domain/repositories/provider/i-google-places.ts";
import type { IGooglePlacesQuota } from "../../domain/repositories/provider/i-search-quota.ts";
import type { ProviderSearchLocation } from "../../domain/repositories/provider/provider-operations.ts";
import { type ProviderSourceRequest, ProviderSourceRequestSchema } from "./provider-write-contract.ts";

export interface GooglePlacesProviderRequest
{
  readonly operationId: string;
  readonly serviceQuery: string;
  readonly location: ProviderSearchLocation;
  readonly deadline: number;
}

export interface GooglePlacesProviderCandidate
{
  readonly place: GooglePlaceSearchResult;
  readonly phone: string;
  readonly location: "WITHIN_CITY" | "UNCONFIRMED";
}

interface GooglePlacesCompletedRead
{
  readonly status: "COMPLETE" | "OUTSIDE_CITY";
  readonly observedAt: number;
  readonly candidates: readonly GooglePlacesProviderCandidate[];
  readonly discardedOutsideCity: number;
}

interface GooglePlacesUnavailableRead
{
  readonly status:
    | "BOUNDARY_UNAVAILABLE"
    | "QUOTA_EXHAUSTED"
    | "SOURCE_UNAVAILABLE"
    | "TIMEOUT";
}

export type GooglePlacesProviderRead = GooglePlacesCompletedRead | GooglePlacesUnavailableRead;

export function googlePlacesProviderWriteRequest(
  operationId: string,
  candidate: GooglePlacesProviderCandidate,
  observedAt: string,
): ProviderSourceRequest
{
  const name = candidate.place.displayName?.text.trim();
  if (!name) throw new Error("Places Provider requires a name");
  const originalPhone = candidate.place.internationalPhoneNumber;
  if (originalPhone === undefined) throw new Error("Places Provider requires a phone");
  const system = "GOOGLE_PLACES";
  const recordId = candidate.place.id;
  const origin = { system, recordId };
  const identifier = { system, value: recordId };
  return ProviderSourceRequestSchema.parse({
    requestId: `places:${operationId}:${recordId}`,
    identifier,
    contribution: {
      identifiers: [identifier],
      sources: [{ ...origin, observedAt, assessedAt: observedAt, producerVersion: 1, presence: "PRESENT" }],
      names: [{ value: name, kind: "TRADE", origin }],
      contactCandidates: [{ kind: "PHONE", value: originalPhone, origin }],
    },
  });
}

/** A Case read uses the resolved city and keeps live Places content in memory. */
export class GooglePlacesProviderSearch
{
  constructor(
    private readonly places: IGooglePlaces,
    private readonly quota: IGooglePlacesQuota,
    private readonly cities: ICities,
    private readonly monthlyCap: number,
  )
  {}

  async search(request: GooglePlacesProviderRequest): Promise<GooglePlacesProviderRead>
  {
    const remaining = request.deadline - Date.now();
    if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 2147483647)
    {
      return { status: "TIMEOUT" };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<GooglePlacesProviderRead>((resolve) =>
    {
      timer = setTimeout(() => resolve({ status: "TIMEOUT" }), remaining);
    });
    try
    {
      return await Promise.race([this.read(request), timeout]);
    }
    finally
    {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async read(request: GooglePlacesProviderRequest): Promise<GooglePlacesProviderRead>
  {
    const timeLeft = (): number => request.deadline - Date.now();
    const cityRegionId = request.location.cityRegionId
      ?? (request.location.neighborhood === undefined ? request.location.regionId : null);
    if (cityRegionId === null) return { status: "BOUNDARY_UNAVAILABLE" };
    // One read for the city and every neighbor it covers.
    const neighbors = request.location.neighboringCities ?? [];
    let boundaries: Awaited<ReturnType<ICities["readBoundaries"]>>;
    try
    {
      boundaries = await this.cities.readBoundaries([
        cityRegionId,
        ...neighbors.map(({ regionId }) => regionId),
      ]);
    }
    catch
    {
      return { status: "BOUNDARY_UNAVAILABLE" };
    }
    const boundary = boundaries.find(({ regionId }) => regionId === cityRegionId);
    if (boundary === undefined) return { status: "BOUNDARY_UNAVAILABLE" };
    const [west, south, east, north] = boundary.bbox;
    const query = GooglePlacesTextQuerySchema.safeParse({
      serviceQuery: request.serviceQuery,
      cityName: request.location.city,
      rectangle: {
        low: { longitude: west, latitude: south },
        high: { longitude: east, latitude: north },
      },
    });
    if (!query.success) return { status: "BOUNDARY_UNAVAILABLE" };
    try
    {
      const quotaTimeout = timeLeft();
      if (quotaTimeout <= 0) return { status: "TIMEOUT" };
      if (await this.quota.reserve(this.monthlyCap, quotaTimeout) === "EXHAUSTED")
      {
        return { status: "QUOTA_EXHAUSTED" };
      }
      const requestTimeout = timeLeft();
      if (requestTimeout <= 0) return { status: "TIMEOUT" };

      const candidates: GooglePlacesProviderCandidate[] = [];
      let discardedOutsideCity = 0;
      const places = await this.places.search(query.data, requestTimeout);
      const observedAt = Date.now();
      const points = places.flatMap(({ location }): CityPoint[] =>
        location === undefined ? [] : [[location.longitude, location.latitude]]
      );
      // A search the person agreed to broaden also keeps a point inside any neighboring city it covers; a neighbor
      // without a boundary keeps none. The city and its neighbors are classified in one call.
      const requests: CityPointsRequest[] = [{ regionId: cityRegionId, revision: boundary.revision, points }];
      for (const neighbor of boundaries)
      {
        if (neighbor.regionId !== cityRegionId)
        {
          requests.push({ regionId: neighbor.regionId, revision: neighbor.revision, points });
        }
      }
      const classified = points.length === 0 ? [] : await this.cities.classifyPoints(requests);
      const origin = points.length === 0
        ? []
        : classified.find(({ regionId }) => regionId === cityRegionId)?.inside;
      if (origin === null || origin === undefined || origin.length !== points.length)
      {
        return { status: "BOUNDARY_UNAVAILABLE" };
      }
      let classifications: readonly boolean[] = origin;
      for (const { regionId, inside } of classified)
      {
        if (regionId === cityRegionId || inside === null || inside.length !== points.length) continue;
        classifications = classifications.map((already, index) => already || inside[index] === true);
      }
      let pointIndex = 0;
      for (const place of places)
      {
        if (place.location !== undefined && classifications[pointIndex++] === false)
        {
          discardedOutsideCity += 1;
          continue;
        }
        if (
          place.businessStatus === "CLOSED_PERMANENTLY" || place.internationalPhoneNumber === undefined
          || !place.displayName?.text.trim()
        )
        {
          continue;
        }
        const phone = Provider.normalizePhone(place.internationalPhoneNumber);
        if (phone !== null)
        {
          candidates.push({
            place,
            phone,
            location: place.location === undefined ? "UNCONFIRMED" : "WITHIN_CITY",
          });
        }
      }
      return {
        status: candidates.length === 0 && discardedOutsideCity > 0 ? "OUTSIDE_CITY" : "COMPLETE",
        observedAt,
        candidates,
        discardedOutsideCity,
      };
    }
    catch
    {
      return { status: timeLeft() <= 0 ? "TIMEOUT" : "SOURCE_UNAVAILABLE" };
    }
  }
}
