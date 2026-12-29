import { expect, it } from "vitest";
import { googlePlacesProviderWriteRequest } from "../src/application/providers/google-places-provider-search.ts";
import { ProviderSourceRequestSchema } from "../src/application/providers/provider-write-contract.ts";

it("prepares only the approved canonical facts from a Places candidate", () =>
{
  const candidate = {
    place: {
      id: "place-1",
      displayName: { text: "Lima" },
      internationalPhoneNumber: "+55 20 90000-0010",
      rating: 4.8,
      formattedAddress: "Foz",
    },
    phone: "+5520900000010",
    location: "WITHIN_CITY" as const,
  };
  const result = googlePlacesProviderWriteRequest("case:1", candidate, "2026-11-27T12:00:00.000Z");
  expect(ProviderSourceRequestSchema.parse(result)).toEqual(result);
  expect(result.identifier).toEqual({ system: "GOOGLE_PLACES", value: "place-1" });
  expect(result.contribution.names?.[0]?.value).toBe("Lima");
  expect(result.contribution.contactCandidates?.[0]?.value).toBe(candidate.place.internationalPhoneNumber);
  expect(result.contribution.descriptions).toBeUndefined();
  expect(result.contribution.locations).toBeUndefined();
});

it("does not write a place without its name", () =>
{
  expect(() =>
    googlePlacesProviderWriteRequest("case:1", {
      place: { id: "place-1" },
      phone: "+5520900000010",
      location: "UNCONFIRMED",
    }, "2026-11-27T12:00:00.000Z")
  ).toThrow();
});
