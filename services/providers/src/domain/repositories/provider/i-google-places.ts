import { z } from "zod";

export const GooglePlacesPointSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

const GooglePlacesRectangleSchema = z.strictObject({
  low: GooglePlacesPointSchema,
  high: GooglePlacesPointSchema,
}).refine(({ low, high }) =>
{
  const longitudeSpan = high.longitude - low.longitude;
  return low.latitude <= high.latitude && (longitudeSpan < 0 ? longitudeSpan + 360 : longitudeSpan) <= 180
    && (low.longitude !== 180 || high.longitude !== -180);
}, "Invalid Google Places search rectangle");

export const GooglePlacesTextQuerySchema = z.strictObject({
  serviceQuery: z.string().trim().min(1),
  cityName: z.string().trim().min(1),
  rectangle: GooglePlacesRectangleSchema,
});

const GooglePlaceContactSchema = z.object({
  id: z.string().min(1),
  displayName: z.object({ text: z.string(), languageCode: z.string().optional() }).optional(),
  internationalPhoneNumber: z.string().optional(),
});
const GooglePlaceSchema = GooglePlaceContactSchema.extend({
  rating: z.number().optional(),
  userRatingCount: z.number().int().nonnegative().optional(),
  formattedAddress: z.string().optional(),
  businessStatus: z.string().optional(),
  location: GooglePlacesPointSchema.optional(),
});
export const GooglePlacesResponseSchema = z.strictObject({ places: z.array(GooglePlaceSchema).optional() });

export type GooglePlacesPoint = z.infer<typeof GooglePlacesPointSchema>;
export type GooglePlaceSearchResult = z.infer<typeof GooglePlaceSchema>;
export type GooglePlacesTextQuery = z.infer<typeof GooglePlacesTextQuerySchema>;

/** What providers reads of Google Places: one text search inside a rectangle; the caller admits the request. */
export interface IGooglePlaces
{
  search(query: GooglePlacesTextQuery, timeoutMs: number): Promise<readonly GooglePlaceSearchResult[]>;
}
