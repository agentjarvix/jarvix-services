import { expect, it, vi } from "vitest";
import { ProviderStorageError } from "../src/domain/exceptions/provider/provider-storage-error.ts";
import {
  ProviderSearchCriteriaSchema,
  ProviderSearchLocationSchema,
} from "../src/domain/repositories/provider/provider-operations.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerIndex } from "../src/infrastructure/elasticsearch/provider/provider-index.ts";

const { alias: providerIndexAlias, name: providerIndexName } = providerIndex();

it("fails ranked search if its single Provider snapshot expires instead of opening a replacement", async () =>
{
  const fetchRequest = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: "controlled-pit" }))
    .mockResolvedValueOnce(
      Response.json({ error: { type: "search_context_missing_exception" } }, { status: 404 }),
    )
    .mockResolvedValueOnce(Response.json({ succeeded: true, num_freed: 0 }));
  const repository = new ElasticsearchProviderRepository(
    "http://provider-request.fixture",
    undefined,
    undefined,
    fetchRequest,
  );
  await expect(repository.search(
    ProviderSearchCriteriaSchema.parse({ terms: ["repair"] }),
    ProviderSearchLocationSchema.parse({ regionId: "019b1000-0000-7000-8000-000000000001", city: "Foz" }),
    { results: 1, bytes: 1024 },
    5000,
    { history: [], preferredProviderIds: [], avoidedProviderIds: [] },
  )).rejects.toBeInstanceOf(ProviderStorageError);
  expect(fetchRequest).toHaveBeenCalledTimes(3);
  expect(
    fetchRequest.mock.calls.map(([input]) =>
      new URL(input instanceof Request ? input.url : input.toString()).pathname
    ),
  )
    .toEqual([`/${providerIndexAlias}/_pit`, "/_search", "/_pit"]);
});

it("does not start ranked retrieval after the original deadline is consumed opening the snapshot", async () =>
{
  vi.useFakeTimers();
  try
  {
    const start = Date.now();
    const fetchRequest = vi.fn<typeof fetch>().mockImplementationOnce(() =>
    {
      vi.setSystemTime(start + 5001);
      return Promise.resolve(Response.json({ id: "controlled-pit" }));
    }).mockResolvedValueOnce(Response.json({ succeeded: true, num_freed: 1 }));
    const repository = new ElasticsearchProviderRepository(
      "http://provider-request.fixture",
      undefined,
      undefined,
      fetchRequest,
    );
    await expect(repository.search(
      ProviderSearchCriteriaSchema.parse({ terms: ["repair"] }),
      ProviderSearchLocationSchema.parse({ regionId: "019b1000-0000-7000-8000-000000000001", city: "Foz" }),
      { results: 1, bytes: 1024 },
      5000,
      { history: [], preferredProviderIds: [], avoidedProviderIds: [] },
    )).rejects.toThrow("Provider search deadline has expired");
    expect(fetchRequest).toHaveBeenCalledTimes(2);
  }
  finally
  {
    vi.useRealTimers();
  }
});

it.each([
  new TypeError("Controlled connection failure"),
  new DOMException("Controlled request timeout", "TimeoutError"),
])("preserves the original transport failure without retrying: %s", async (cause) =>
{
  const fetchRequest = vi.fn<typeof fetch>().mockRejectedValue(cause);
  const repository = new ElasticsearchProviderRepository(
    "http://provider-request.fixture",
    undefined,
    undefined,
    fetchRequest,
  );
  const failure = await repository.initialize().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProviderStorageError);
  if (!(failure instanceof ProviderStorageError)) throw new Error("Expected Provider storage failure");
  expect(failure.name).toBe("ProviderStorageError");
  expect(failure.message).toBe("Elasticsearch Provider request outcome is unconfirmed");
  expect(failure.retryable).toBe(true);
  expect(failure.cause).toBe(cause);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
});

it.each([200, 503])("preserves the JSON reader failure and observed HTTP %s", async (status) =>
{
  const response = new Response("Controlled non-JSON response", { status });
  const readJson = vi.spyOn(response, "json");
  const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(response);
  const repository = new ElasticsearchProviderRepository(
    "http://provider-request.fixture",
    undefined,
    undefined,
    fetchRequest,
  );
  const failure = await repository.initialize().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProviderStorageError);
  if (!(failure instanceof ProviderStorageError)) throw new Error("Expected Provider storage failure");
  expect(failure.name).toBe("ProviderStorageError");
  expect(failure.message).toBe(
    `Elasticsearch Provider response JSON could not be read (HTTP ${String(status)})`,
  );
  expect(failure.retryable).toBe(true);
  expect(failure.cause).toBeInstanceOf(SyntaxError);
  expect(readJson).toHaveBeenCalledTimes(1);
  await expect(readJson.mock.results[0]?.value).rejects.toBe(failure.cause);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
});

it.each([400, 404, 429, 503])(
  "preserves the existing classification of a JSON HTTP %s error",
  async (status) =>
  {
    const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ error: { type: "controlled_error" } }, { status }),
    );
    const repository = new ElasticsearchProviderRepository(
      "http://provider-request.fixture",
      undefined,
      undefined,
      fetchRequest,
    );
    await expect(repository.initialize()).rejects.toMatchObject({
      name: "ElasticsearchProviderRequestError",
      message: "Elasticsearch Provider request failed",
      statusCode: status,
      errorType: "controlled_error",
      retryable: status === 429 || status >= 500,
    });
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  },
);

it.each([200, 409])("preserves missing-alias initialization and index creation HTTP %s", async (status) =>
{
  const aliases = { [providerIndexName]: { aliases: { [providerIndexAlias]: {} } } };
  const fetchRequest = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ acknowledged: true }))
    .mockResolvedValueOnce(Response.json({ error: { type: "index_not_found_exception" } }, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json(
        status === 409 ? { error: { type: "resource_already_exists_exception" } } : { acknowledged: true },
        { status },
      ),
    )
    .mockResolvedValueOnce(Response.json(aliases))
    .mockResolvedValueOnce(Response.json({ acknowledged: true }));
  const repository = new ElasticsearchProviderRepository(
    "http://provider-request.fixture",
    undefined,
    undefined,
    fetchRequest,
  );
  await expect(repository.initialize()).resolves.toBeUndefined();
  expect(fetchRequest).toHaveBeenCalledTimes(5);
  expect(fetchRequest.mock.calls.map(([input, options]) =>
  {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    return `${options?.method} ${url.pathname}`;
  })).toEqual([
    `PUT /_index_template/${providerIndexName}`,
    `GET /_alias/${providerIndexAlias}`,
    `PUT /${providerIndexName}`,
    `GET /_alias/${providerIndexAlias}`,
    `PUT /${providerIndexName}/_mapping`,
  ]);
});
