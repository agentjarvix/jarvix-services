import type { z } from "zod";
import {
  type GooglePlaceSearchResult,
  GooglePlacesResponseSchema,
  type GooglePlacesTextQuery,
  GooglePlacesTextQuerySchema,
  type IGooglePlaces,
} from "../../domain/repositories/provider/i-google-places.ts";

export type GooglePlacesReadErrorCode = "HTTP_ERROR" | "NETWORK_ERROR" | "INVALID_RESPONSE" | "TIMEOUT";

export class GooglePlacesReadError extends Error
{
  constructor(readonly code: GooglePlacesReadErrorCode, readonly status?: number)
  {
    super(`Google Places read failed: ${code}`);
    this.name = "GooglePlacesReadError";
  }
}

/** Caller admits the request and keeps returned Places data transient. */
export class GooglePlacesClient implements IGooglePlaces
{
  constructor(
    private readonly apiKey: string,
    private readonly fetchRequest: typeof fetch = fetch,
  )
  {}

  async search(query: GooglePlacesTextQuery, timeoutMs: number): Promise<readonly GooglePlaceSearchResult[]>
  {
    const { serviceQuery, cityName, rectangle } = GooglePlacesTextQuerySchema.parse(query);
    const response = await this.read(
      "places:searchText",
      "places.id,places.displayName,places.internationalPhoneNumber,places.rating,places.userRatingCount,places.formattedAddress,places.businessStatus,places.location",
      GooglePlacesResponseSchema,
      timeoutMs,
      JSON.stringify({
        textQuery: `${serviceQuery} in ${cityName}`,
        pageSize: 20,
        locationRestriction: { rectangle },
        includePureServiceAreaBusinesses: true,
      }),
    );
    return response.places ?? [];
  }

  private async read<Result>(
    resource: string,
    fieldMask: string,
    schema: z.ZodType<Result>,
    timeoutMs: number,
    body?: string,
  ): Promise<Result>
  {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
    {
      throw new RangeError("Invalid Google Places read timeout");
    }
    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) =>
    {
      timer = setTimeout(() =>
      {
        controller.abort();
        reject(new GooglePlacesReadError("TIMEOUT"));
      }, timeoutMs);
    });
    const operation = async (): Promise<Result> =>
    {
      let response: Response;
      try
      {
        response = await this.fetchRequest(`https://places.googleapis.com/v1/${resource}`, {
          method: body === undefined ? "GET" : "POST",
          redirect: "error",
          headers: {
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            "X-Goog-Api-Key": this.apiKey,
            "X-Goog-FieldMask": fieldMask,
          },
          ...(body === undefined ? {} : { body }),
          signal: controller.signal,
        });
      }
      catch
      {
        throw new GooglePlacesReadError(controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR");
      }
      if (Date.now() >= deadline) throw new GooglePlacesReadError("TIMEOUT");
      if (!response.ok) throw new GooglePlacesReadError("HTTP_ERROR", response.status);
      let responseBody: unknown;
      try
      {
        responseBody = await response.json();
      }
      catch
      {
        throw new GooglePlacesReadError(controller.signal.aborted ? "TIMEOUT" : "INVALID_RESPONSE");
      }
      if (Date.now() >= deadline) throw new GooglePlacesReadError("TIMEOUT");
      const parsed = schema.safeParse(responseBody);
      if (!parsed.success) throw new GooglePlacesReadError("INVALID_RESPONSE");
      return parsed.data;
    };
    try
    {
      return await Promise.race([operation(), timeout]);
    }
    finally
    {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
