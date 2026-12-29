import { afterEach, expect, it, vi } from "vitest";
import {
  GooglePlacesClient,
  GooglePlacesReadError,
} from "../src/infrastructure/google-places/google-places-client.ts";

const rectangle = {
  low: { latitude: -25.7, longitude: -54.7 },
  high: { latitude: -25.3, longitude: -54.3 },
};
const query = { serviceQuery: "private query", cityName: "Foz do Iguaçu", rectangle };
const location = { latitude: -25.5, longitude: -54.5 };

afterEach(() => vi.useRealTimers());

it("requests only the decided fields and returns transient data", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    places: [{
      id: "place-id",
      displayName: { text: "Name", languageCode: "pt" },
      internationalPhoneNumber: "+55 20 3000-0001",
      rating: 4.5,
      userRatingCount: 25,
      formattedAddress: "Address",
      businessStatus: "OPERATIONAL",
      location,
      ignored: "extra",
    }],
  }));
  const client = new GooglePlacesClient("secret-key", fetchRequest);
  await expect(client.search(query, 3000)).resolves.toEqual([{
    id: "place-id",
    displayName: { text: "Name", languageCode: "pt" },
    internationalPhoneNumber: "+55 20 3000-0001",
    rating: 4.5,
    userRatingCount: 25,
    formattedAddress: "Address",
    businessStatus: "OPERATIONAL",
    location,
  }]);
  const [url, request] = fetchRequest.mock.calls[0] ?? [];
  expect(url).toBe("https://places.googleapis.com/v1/places:searchText");
  expect(request?.method).toBe("POST");
  expect(request?.redirect).toBe("error");
  expect(request?.headers).toEqual({
    "Content-Type": "application/json",
    "X-Goog-Api-Key": "secret-key",
    "X-Goog-FieldMask":
      "places.id,places.displayName,places.internationalPhoneNumber,places.rating,places.userRatingCount,places.formattedAddress,places.businessStatus,places.location",
  });
  expect(typeof request?.body).toBe("string");
  if (typeof request?.body !== "string") throw new Error("Expected JSON request body");
  expect(JSON.parse(request.body)).toEqual({
    textQuery: "private query in Foz do Iguaçu",
    pageSize: 20,
    locationRestriction: { rectangle },
    includePureServiceAreaBusinesses: true,
  });
});

it("accepts omitted optional fields and the empty response", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ places: [{ id: "id" }] }))
    .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ places: [] }));
  const client = new GooglePlacesClient("key", fetchRequest);
  await expect(client.search(query, 3000)).resolves.toEqual([{ id: "id" }]);
  await expect(client.search(query, 3000)).resolves.toEqual([]);
  await expect(client.search(query, 3000)).resolves.toEqual([]);
});

it("rejects an invalid city rectangle before making a request", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>();
  const client = new GooglePlacesClient("key", fetchRequest);
  await expect(client.search({ ...query, rectangle: { low: rectangle.high, high: rectangle.low } }, 3000))
    .rejects.toThrow("Invalid Google Places search rectangle");
  expect(fetchRequest).not.toHaveBeenCalled();
});

it.each([400, 401, 403, 429, 500])(
  "reports HTTP %s without leaking key, query, or response",
  async (status) =>
  {
    const client = new GooglePlacesClient(
      "secret-key",
      vi.fn<typeof fetch>().mockResolvedValue(new Response("secret-key private query", { status })),
    );
    const failure: unknown = await client.search(query, 3000).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GooglePlacesReadError);
    expect(failure).toMatchObject({ code: "HTTP_ERROR", status });
    expect(String(failure)).not.toContain("secret-key");
    expect(String(failure)).not.toContain("private query");
  },
);

it("distinguishes invalid response and network errors without leaking details", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("secret-key private query"))
    .mockResolvedValueOnce(Response.json({ places: [{ id: 123 }] }))
    .mockResolvedValueOnce(Response.json({ error: "secret-key private query" }))
    .mockResolvedValueOnce(new Response("secret-key private query"));
  const client = new GooglePlacesClient("secret-key", fetchRequest);
  const failure: unknown = await client.search(query, 3000).catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: "NETWORK_ERROR" });
  expect(String(failure)).not.toContain("secret-key");
  expect(String(failure)).not.toContain("private query");
  await expect(client.search(query, 3000)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  await expect(client.search(query, 3000)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  await expect(client.search(query, 3000)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});

it.each(["request", "body"])("enforces the total deadline during %s", async (phase) =>
{
  vi.useFakeTimers();
  const response = new Response(
    new ReadableStream({
      start()
      {},
    }),
  );
  const fetchRequest = phase === "request"
    ? vi.fn<typeof fetch>(() =>
      new Promise<Response>(() =>
      {})
    )
    : vi.fn<typeof fetch>().mockResolvedValue(response);
  const operation = new GooglePlacesClient("key", fetchRequest).search(query, 50);
  const failure = expect(operation).rejects.toMatchObject({ code: "TIMEOUT" });
  await vi.advanceTimersByTimeAsync(51);
  await failure;
});
