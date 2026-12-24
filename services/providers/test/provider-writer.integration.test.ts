import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import type { ProviderSourceContribution } from "../src/domain/entities/provider/provider-facts.ts";
import type { Provider } from "../src/domain/entities/provider/provider.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerIndex } from "../src/infrastructure/elasticsearch/provider/provider-index.ts";
import { providerSourceProjectionHash } from "../src/infrastructure/provider-write/provider-source-proof.ts";
import {
  type ProviderSourceRequest,
  type ProviderSourceResult,
} from "../src/infrastructure/provider-write/provider-write-contract.ts";
import {
  type ProviderWriteObservation,
  ProviderWriter,
} from "../src/infrastructure/provider-write/provider-writer.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";

const recordedAt = "2026-12-06T00:00:00Z";
let elasticsearch: ElasticsearchEnvironment | undefined;
let database: DatabaseEnvironment | undefined;
let pool: pg.Pool | undefined;
let owner: pg.Pool | undefined;
let repository: ElasticsearchProviderRepository;
let writer: ProviderWriter;
let sequence = 0;

/** The bulk request a test lets time out, to send it later. */
interface TimedOutBulk
{
  readonly input: Parameters<typeof fetch>[0];
  readonly options: RequestInit | undefined;
}

interface ProviderKeyRow
{
  readonly key: string;
  readonly provider_id: string;
}

/** A unique phone for this run: the shared index and keys outlive no test but the run shares them. */
function phone(): string
{
  sequence++;
  return `+55459${String(Date.now() % 100000000).padStart(8, "0").slice(0, 4)}${
    String(sequence).padStart(4, "0")
  }`;
}

function request(recordId: string, phones: readonly string[], contentHash = "facts"): ProviderSourceRequest
{
  const origin = { system: "OVERTURE", recordId };
  const contribution: ProviderSourceContribution = {
    sources: [{
      ...origin,
      presence: "PRESENT",
      producerVersion: 1,
      sourceRelease: "2026-12",
      contentHash,
      observedAt: recordedAt,
      assessedAt: recordedAt,
    }],
    names: [{ value: recordId, kind: "TRADE", origin }],
    contactCandidates: phones.map((value) => ({ kind: "PHONE", value, origin })),
  };
  return { requestId: recordId, identifier: { system: "OVERTURE_GERS", value: recordId }, contribution };
}

function written(result: ProviderSourceResult | undefined): Provider
{
  if (result === undefined || !("provider" in result)) throw new Error("Provider source was refused");
  return result.provider;
}

async function keys(...values: readonly string[]): Promise<readonly ProviderKeyRow[]>
{
  if (owner === undefined) throw new Error("Database is not started");
  return (await owner.query<ProviderKeyRow>(
    "SELECT key, provider_id FROM public.provider_key WHERE key = ANY($1) ORDER BY key",
    [values],
  )).rows;
}

beforeAll(async () =>
{
  elasticsearch = await startElasticsearchEnvironment();
  repository = new ElasticsearchProviderRepository(
    elasticsearch.node,
    undefined,
    undefined,
    undefined,
    elasticsearch.indexPrefix,
  );
  await repository.initialize();
  database = await startDatabaseEnvironment();
  pool = new pg.Pool({ connectionString: database.connectionUrl("providers_loader_login"), max: 4 });
  owner = new pg.Pool({ connectionString: database.connectionUrl("providers_owner"), max: 1 });
  writer = new ProviderWriter(pool, repository);
}, 300000);

afterAll(async () =>
{
  await pool?.end();
  await owner?.end();
  await database?.stop();
  await elasticsearch?.stop();
}, 300000);

describe("Provider writer", () =>
{
  it("writes two cities at once that share a phone into one Provider with both sources", async () =>
  {
    const shared = phone();
    const [first, second] = await Promise.all([
      writer.write([request("city-a-place", [shared, phone()])]),
      writer.write([request("city-b-place", [shared])]),
    ]);
    const provider = written(second[0]);
    expect(written(first[0]).providerId).toBe(provider.providerId);
    const stored = await repository.read(provider.providerId);
    expect(stored?.sources.map((source) => source.recordId).sort()).toEqual(["city-a-place", "city-b-place"]);
    expect(await keys(`phone:${shared}`, "id:OVERTURE_GERS:city-a-place", "id:OVERTURE_GERS:city-b-place"))
      .toEqual([
        { key: "id:OVERTURE_GERS:city-a-place", provider_id: provider.providerId },
        { key: "id:OVERTURE_GERS:city-b-place", provider_id: provider.providerId },
        { key: `phone:${shared}`, provider_id: provider.providerId },
      ]);
  });

  it("keeps the provider_id when a source is written again after a failed bulk request", async () =>
  {
    const shared = phone();
    const existing = written((await writer.write([request("retry-first", [shared])]))[0]);
    let failures = 1;
    const failing = new ProviderWriter(
      pool ?? new pg.Pool(),
      new ElasticsearchProviderRepository(
        elasticsearch?.node ?? "",
        undefined,
        undefined,
        (input, options) =>
        {
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes("/_bulk") && failures > 0)
          {
            failures--;
            return Promise.resolve(Response.json({ error: { type: "fixture" } }, { status: 503 }));
          }
          return fetch(input, options);
        },
        elasticsearch?.indexPrefix,
      ),
    );
    await expect(failing.write([request("retry-second", [shared])])).rejects.toMatchObject({
      retryable: true,
    });
    // The bulk request may have reached Elasticsearch, so its keys stay with the Provider it named.
    expect(await keys("id:OVERTURE_GERS:retry-second")).toEqual([
      { key: "id:OVERTURE_GERS:retry-second", provider_id: existing.providerId },
    ]);
    const retried = written((await failing.write([request("retry-second", [shared])]))[0]);
    expect(retried.providerId).toBe(existing.providerId);
    expect(retried.sources.map((source) => source.recordId)).toEqual(["retry-first", "retry-second"]);
    const again = written((await failing.write([request("retry-second", [shared])]))[0]);
    expect(again).toEqual(retried);
  });

  it("does not create a Provider twice when a partial bulk request is retried", async () =>
  {
    if (elasticsearch === undefined || pool === undefined) throw new Error("Environment is not started");
    const node = elasticsearch.node;
    const index = providerIndex(elasticsearch.indexPrefix).name;
    const existing = written((await writer.write([request("partial-existing", [phone()])]))[0]);
    let concurrent = true;
    // Another write changes the existing Provider after it was read, so its index item is a version conflict
    // while the new Provider's create item succeeds.
    const partial = new ProviderWriter(
      pool,
      new ElasticsearchProviderRepository(
        node,
        undefined,
        undefined,
        async (input, options) =>
        {
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes("/_bulk") && concurrent)
          {
            concurrent = false;
            const document: unknown =
              await (await fetch(new URL(`${index}/_doc/${existing.providerId}`, node)))
                .json();
            if (typeof document !== "object" || document === null || !("_source" in document))
            {
              throw new Error("Expected the existing Provider document");
            }
            const bumped = await fetch(new URL(`${index}/_doc/${existing.providerId}?refresh=true`, node), {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(document._source),
            });
            expect(bumped.ok).toBe(true);
          }
          return fetch(input, options);
        },
        elasticsearch.indexPrefix,
      ),
    );
    const group = [request("partial-existing", [phone()], "changed"), request("partial-fresh", [phone()])];
    await expect(partial.write(group)).rejects.toMatchObject({ retryable: true });
    const created = await keys("id:OVERTURE_GERS:partial-fresh");
    expect(created).toHaveLength(1);
    const [retriedExisting, retriedFresh] = (await partial.write(group)).map(written);
    expect(retriedExisting?.providerId).toBe(existing.providerId);
    expect(retriedFresh?.providerId).toBe(created[0]?.provider_id);
    expect(await repository.findByIdentifier({ system: "OVERTURE_GERS", value: "partial-fresh" }))
      .toMatchObject({ providerId: retriedFresh?.providerId });
  });

  it("writes two groups whose keys come in reverse order without a deadlock", async () =>
  {
    const [first, second] = [phone(), phone()];
    const results = await Promise.all([
      writer.write([request("order-a", [first]), request("order-b", [second])]),
      writer.write([request("order-c", [second]), request("order-d", [first])]),
    ]);
    const [a, b] = results[0].map(written);
    const [c, d] = results[1].map(written);
    expect(d?.providerId).toBe(a?.providerId);
    expect(c?.providerId).toBe(b?.providerId);
    expect(a?.providerId).not.toBe(b?.providerId);
  });

  it("releases the key of a phone its source no longer has", async () =>
  {
    const [before, after] = [phone(), phone()];
    const provider = written((await writer.write([request("moved-phone", [before])]))[0]);
    const moved = written((await writer.write([request("moved-phone", [after], "moved")]))[0]);
    expect(moved.providerId).toBe(provider.providerId);
    expect(moved.phoneKeys).toEqual([after]);
    expect(await keys(`phone:${before}`, `phone:${after}`)).toEqual([
      { key: `phone:${after}`, provider_id: provider.providerId },
    ]);
  });

  it("refuses a source whose phones belong to two Providers and one without a usable phone, keeping no key", async () =>
  {
    const [first, second] = [phone(), phone()];
    await writer.write([request("conflict-a", [first]), request("conflict-b", [second])]);
    const results = await writer.write([request("conflict-both", [first, second]), request("no-phone", [])]);
    expect(results).toEqual([
      {
        refusal: {
          reason: "PHONE_IDENTITY_CONFLICT",
          identifier: { system: "OVERTURE_GERS", value: "conflict-both" },
        },
      },
      { refusal: { reason: "NO_USABLE_PHONE", identifier: { system: "OVERTURE_GERS", value: "no-phone" } } },
    ]);
    expect(await keys("id:OVERTURE_GERS:conflict-both", "id:OVERTURE_GERS:no-phone")).toEqual([]);
  });

  it("refuses a known CNPJ that joins two Providers with the proof of the source it keeps", async () =>
  {
    const [kept, other] = [phone(), phone()];
    const cnpj = "12345678000190";
    const origin = { system: "RECEITA_FEDERAL", recordId: cnpj };
    const registry = (phones: readonly string[]): ProviderSourceRequest => ({
      requestId: cnpj,
      identifier: { system: "CNPJ", value: cnpj },
      contribution: {
        sources: [{
          ...origin,
          presence: "PRESENT",
          producerVersion: 1,
          observedAt: recordedAt,
          assessedAt: recordedAt,
        }],
        contactCandidates: phones.map((value) => ({ kind: "PHONE", value, origin })),
      },
    });
    const retained = written((await writer.write([registry([kept])]))[0]);
    await writer.write([request("cnpj-other", [other])]);
    const source = retained.sources[0];
    if (source === undefined) throw new Error("Expected the retained CNPJ source");
    expect(await writer.write([registry([kept, other])])).toEqual([{
      refusal: {
        reason: "PHONE_IDENTITY_CONFLICT",
        identifier: { system: "CNPJ", value: cnpj },
        retained: {
          providerId: retained.providerId,
          providerSourceProjectionHash: providerSourceProjectionHash(retained, source),
        },
      },
    }]);
  });

  it("recognizes a written source by its identifier even when its latest record has no phone", async () =>
  {
    const provider = written((await writer.write([request("phone-dropped", [phone()])]))[0]);
    const updated = written((await writer.write([request("phone-dropped", [], "dropped")]))[0]);
    expect(updated.providerId).toBe(provider.providerId);
  });

  it("releases the keys of a deleted Provider", async () =>
  {
    const shared = phone();
    const provider = written((await writer.write([request("deleted", [shared])]))[0]);
    const deleted = await writer.delete(provider.providerId);
    expect(deleted.deletedAt).toBeDefined();
    expect(await keys(`phone:${shared}`, "id:OVERTURE_GERS:deleted")).toEqual([]);
  });

  it("reports where each write transaction spent its time", async () =>
  {
    const observations: ProviderWriteObservation[] = [];
    await writer.write([request("timed-a", [phone()]), request("timed-b", [phone()])], {
      observe: (observation) => observations.push(observation),
    });
    expect(observations).toHaveLength(1);
    const [observation] = observations;
    if (observation === undefined) throw new Error("Expected one observation");
    expect(observation).toMatchObject({ requests: 2 });
    for (
      const milliseconds of [
        observation.poolMilliseconds,
        observation.lockMilliseconds,
        observation.bulkMilliseconds,
      ]
    )
    {
      expect(Number.isInteger(milliseconds)).toBe(true);
      expect(milliseconds).toBeGreaterThanOrEqual(0);
    }
    // The bulk write is the only part that waits on the index; the parts never add up to more than the whole.
    expect(observation.bulkMilliseconds).toBeGreaterThan(0);
    expect(
      observation.poolMilliseconds + observation.lockMilliseconds + observation.bulkMilliseconds,
    ).toBeLessThanOrEqual(observation.milliseconds + 3);
  });

  it("waits for the index refresh by default and only skips it when the caller says so", async () =>
  {
    if (elasticsearch === undefined || pool === undefined) throw new Error("Test environment required");
    const bulks: string[] = [];
    const counting = new ProviderWriter(
      pool,
      new ElasticsearchProviderRepository(
        elasticsearch.node,
        undefined,
        undefined,
        (input, options) =>
        {
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes("/_bulk")) bulks.push(new URL(url).searchParams.get("refresh") ?? "");
          return fetch(input, options);
        },
        elasticsearch.indexPrefix,
      ),
    );
    await counting.write([request("refresh-default", [phone()])]);
    await counting.write([request("refresh-off", [phone()])], { waitForRefresh: false });
    await counting.write([request("refresh-on", [phone()])], { waitForRefresh: true });
    expect(bulks).toEqual(["wait_for", "false", "wait_for"]);
  });

  it("pages what a write did not wait to make searchable in the next source view", async () =>
  {
    const shared = phone();
    const provider = written(
      (await writer.write([request("view-after-write", [shared])], { waitForRefresh: false }))[0],
    );
    const view = await repository.openSourceView();
    try
    {
      let cursor: string | null = null;
      const seen: string[] = [];
      do
      {
        const page = await repository.sourcePage("OVERTURE", view, cursor, 500);
        seen.push(...page.providers.map((entry) => entry.providerId));
        cursor = page.cursor;
      }
      while (cursor !== null);
      expect(seen).toContain(provider.providerId);
    }
    finally
    {
      await repository.closeSourceView(view);
    }
  });

  it("makes what a write did not wait for searchable with one refresh", async () =>
  {
    const provider = written(
      (await writer.write([request("refreshed-on-demand", [phone()])], { waitForRefresh: false }))[0],
    );
    await repository.refresh();
    expect(
      (await repository.findByIdentifier({ system: "OVERTURE_GERS", value: "refreshed-on-demand" }))
        ?.providerId,
    )
      .toBe(provider.providerId);
  });

  it("finds the owners of a batch of identifiers as the per-identifier lookup does, in one search", async () =>
  {
    if (elasticsearch === undefined) throw new Error("Elasticsearch environment required");
    const { node, indexPrefix } = elasticsearch;
    const searches: string[] = [];
    const counting = new ElasticsearchProviderRepository(
      node,
      undefined,
      undefined,
      (input, options) =>
      {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.includes("/_search")) searches.push(url);
        return fetch(input, options);
      },
      indexPrefix,
    );
    const owned = written((await writer.write([request("lookup-owned", [phone()])]))[0]);
    const other = written((await writer.write([request("lookup-other", [phone()])]))[0]);
    const identifiers = [
      { system: "OVERTURE_GERS", value: "lookup-none" },
      { system: "OVERTURE_GERS", value: "lookup-owned" },
      { system: "OVERTURE_GERS", value: "lookup-other" },
      { system: "OVERTURE_GERS", value: " lookup-owned " },
    ];
    const perItem = await Promise.all(
      identifiers.map((identifier) => repository.findByIdentifier(identifier)),
    );
    searches.length = 0;
    const batch = await counting.findByIdentifiers(identifiers);
    expect(searches).toHaveLength(1);
    expect(batch).toEqual(perItem);
    expect(batch.map((provider) => provider?.providerId ?? null)).toEqual([
      null,
      owned.providerId,
      other.providerId,
      owned.providerId,
    ]);
    expect(await counting.findByIdentifiers([])).toEqual([]);
    // A second owner of one identifier is refused by both lookups, wherever it sits in the batch.
    const document = new URL(
      `${providerIndex(indexPrefix).name}/_update/${other.providerId}?refresh=true`,
      node,
    );
    const duplicated = await fetch(document, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        script: {
          source: "ctx._source.identifiers.add(params.identifier)",
          params: { identifier: { system: "OVERTURE_GERS", value: "lookup-owned" } },
        },
      }),
    });
    expect(duplicated.ok).toBe(true);
    const refusal = { message: "Source identifier belongs to multiple Providers" };
    const duplicate = { system: "OVERTURE_GERS", value: "lookup-owned" };
    const none = { system: "OVERTURE_GERS", value: "lookup-none" };
    await expect(repository.findByIdentifier(duplicate)).rejects.toMatchObject(refusal);
    await expect(counting.findByIdentifiers(identifiers)).rejects.toMatchObject(refusal);
    await expect(counting.findByIdentifiers([none, duplicate])).rejects.toMatchObject(refusal);
  });

  it("keeps one Provider when a bulk that timed out lands after the retry read its documents", async () =>
  {
    if (elasticsearch === undefined || pool === undefined) throw new Error("Test environment required");
    let timedOut: TimedOutBulk | undefined;
    let landed = false;
    const delayed = new ProviderWriter(
      pool,
      new ElasticsearchProviderRepository(
        elasticsearch.node,
        undefined,
        undefined,
        async (input, options) =>
        {
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes("/_bulk"))
          {
            if (timedOut === undefined)
            {
              // The first bulk never answers in time: Elasticsearch still has it and applies it later.
              timedOut = { input, options };
              throw new Error("The bulk request timed out");
            }
            if (!landed)
            {
              landed = true;
              await fetch(timedOut.input, timedOut.options);
            }
          }
          return fetch(input, options);
        },
        elasticsearch.indexPrefix,
      ),
    );
    const shared = phone();
    const attempt = request("late-bulk", [shared]);
    await expect(delayed.write([attempt])).rejects.toMatchObject({ retryable: true });
    let retried: Provider | undefined;
    for (let retry = 0; retry < 3 && retried === undefined; retry++)
    {
      try
      {
        retried = written((await delayed.write([attempt]))[0]);
      }
      catch (error)
      {
        expect(error).toMatchObject({ retryable: true });
      }
    }
    await repository.refresh();
    // One identifier, one owner: this lookup refuses a second Provider.
    const owner = await repository.findByIdentifier({ system: "OVERTURE_GERS", value: "late-bulk" });
    expect(owner?.providerId).toBe(retried?.providerId);
    expect(await keys(`phone:${shared}`, "id:OVERTURE_GERS:late-bulk")).toEqual([
      { key: "id:OVERTURE_GERS:late-bulk", provider_id: owner?.providerId },
      { key: `phone:${shared}`, provider_id: owner?.providerId },
    ]);
  });

  it("writes a source under the same id when the document its keys name was removed outside the writer", async () =>
  {
    if (elasticsearch === undefined) throw new Error("Elasticsearch environment required");
    const shared = phone();
    const removed = written((await writer.write([request("removed", [shared])]))[0]);
    const deletion = await fetch(
      new URL(
        `${providerIndex(elasticsearch.indexPrefix).name}/_doc/${removed.providerId}?refresh=true`,
        elasticsearch.node,
      ),
      { method: "DELETE" },
    );
    expect(deletion.ok).toBe(true);
    const repaired = written((await writer.write([request("removed", [shared])]))[0]);
    expect(repaired.providerId).toBe(removed.providerId);
    expect(await keys(`phone:${shared}`, "id:OVERTURE_GERS:removed")).toEqual([
      { key: "id:OVERTURE_GERS:removed", provider_id: repaired.providerId },
      { key: `phone:${shared}`, provider_id: repaired.providerId },
    ]);
  });
});
