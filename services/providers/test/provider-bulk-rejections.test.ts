import { describe, expect, it, vi } from "vitest";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { bulkRejectionResponse } from "./support/deferred-write-proxy.ts";
const writes: readonly Provider[] = [1, 2].map((index) =>
{
  const identifier = { system: "CNPJ", value: `rejection-${String(index)}` };
  const origin = { system: "RECEITA_FEDERAL", recordId: identifier.value };
  return Provider.fromSource(
    {
      contactCandidates: [{ kind: "PHONE", value: `+552098000000${String(index)}`, origin }],
      sources: [{
        ...origin,
        presence: "PRESENT",
        producerVersion: 2,
        sourceRelease: "2026-09",
        contentHash: "facts",
        observedAt: "2026-10-01T00:00:00Z",
        assessedAt: "2026-10-01T00:00:00Z",
      }],
    },
    identifier,
    `019b0000-0000-7000-8000-00000000900${String(index)}`,
    "2026-10-01T00:00:00Z",
  );
});
type BulkFixtureResponse = (body: string) => Response;
function repository(bulk: BulkFixtureResponse): ElasticsearchProviderRepository
{
  return new ElasticsearchProviderRepository(
    "http://rejection.fixture",
    undefined,
    undefined,
    (input, options) =>
    {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/_bulk") && typeof options?.body === "string")
      {
        return Promise.resolve(bulk(options.body));
      }
      throw new Error(`Unexpected fixture path ${url.pathname}`);
    },
  );
}
function responseWithStatuses(statuses: readonly number[], mode = "valid"): Response
{
  return Response.json({
    errors: mode !== "inconsistent-errors" && mode !== "confirmed",
    items: statuses.map((status, index) => ({
      create: {
        _index: mode === "wrong-index" ? "unexpected-index" : "providers-v1",
        _id: mode === "wrong-id" ? "unexpected-id" : writes[index]?.providerId,
        status: mode === "wrong-status" ? String(status) : status,
        ...(status === 201
          ? { result: "created", _seq_no: 1, _primary_term: 1, _shards: { failed: 0 } }
          : {
            error: {
              type: "fixture_rejection",
              ...(mode === "missing-reason" ? {} : { reason: "No mutation" }),
            },
          }),
      },
    })),
  });
}
describe("Complete grouped rejection classification", () =>
{
  it.each([400, 403])("classifies a complete all-item %s refusal as definite/nonretryable", async (status) =>
  {
    await expect(repository((body) => bulkRejectionResponse(body, status)).writeGroup(writes, new Map()))
      .rejects.toMatchObject({ retryable: false, message: "Provider group was permanently rejected" });
  });
  it("accepts different permanent refusal statuses only when every identity/item is valid", async () =>
  {
    await expect(repository(() => responseWithStatuses([400, 403])).writeGroup(writes, new Map())).rejects
      .toMatchObject({ retryable: false });
  });
  it.each([408, 409, 429, 503])("retains retry for %s transient/CAS/unknown outcomes", async (status) =>
  {
    await expect(repository((body) => bulkRejectionResponse(body, status)).writeGroup(writes, new Map()))
      .rejects.toMatchObject({ retryable: true });
  });
  it.each(["wrong-id", "wrong-index", "wrong-status", "missing-reason", "inconsistent-errors"])(
    "does not release identities on %s metadata",
    async (mode) =>
    {
      await expect(repository(() => responseWithStatuses([403, 403], mode)).writeGroup(writes, new Map()))
        .rejects.toMatchObject({ retryable: true });
    },
  );
  it.each([[201, 403], [400, 429]])(
    "retains the group for partial or mixed transient rejection %s/%s",
    async (firstStatus, secondStatus) =>
    {
      await expect(
        repository(() => responseWithStatuses([firstStatus, secondStatus])).writeGroup(writes, new Map()),
      ).rejects
        .toMatchObject({ retryable: true });
    },
  );
  it("writes the group in one bulk request with the write budget", async () =>
  {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const bodies: string[] = [];
    try
    {
      await repository((body) =>
      {
        bodies.push(body);
        return responseWithStatuses([201, 201], "confirmed");
      }).writeGroup(writes, new Map());
      expect(bodies).toHaveLength(1);
      expect(timeout.mock.calls).toEqual([[60000]]);
    }
    finally
    {
      timeout.mockRestore();
    }
  });
});
