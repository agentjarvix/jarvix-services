import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DatabaseEnvironment,
  startDatabaseEnvironment,
} from "../persistence/postgresql/support/database-environment.ts";
import {
  type ProviderIdentifier,
  type ProviderSourceContribution,
} from "../src/domain/entities/provider/provider-facts.ts";
import { type Provider } from "../src/domain/entities/provider/provider.ts";
import {
  type ProviderDiscoveryCandidate,
  ProviderSearchCriteriaSchema,
} from "../src/domain/repositories/provider/provider-operations.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerIndex } from "../src/infrastructure/elasticsearch/provider/provider-index.ts";
import { providerDiscoveryQuery } from "../src/infrastructure/elasticsearch/provider/provider-search-query.ts";
import { ProviderWriter } from "../src/infrastructure/provider-write/provider-writer.ts";
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";

const recordedAt = "2026-10-01T00:00:00Z";
let container: ElasticsearchEnvironment | undefined;
let database: DatabaseEnvironment | undefined;
let pool: pg.Pool | undefined;
let writer: ProviderWriter;
let node: string;
let repository: ElasticsearchProviderRepository;
let alias: string;

function contribution(recordId: string, phone: string, countryCode?: string): ProviderSourceContribution
{
  const origin = { system: "OVERTURE", recordId };
  return {
    sources: [{
      ...origin,
      presence: "PRESENT",
      producerVersion: 1,
      observedAt: recordedAt,
      assessedAt: recordedAt,
    }],
    contactCandidates: [{ kind: "PHONE", value: phone, origin, ...(countryCode ? { countryCode } : {}) }],
  };
}

/** One source written through the Provider writer. */
async function source(
  identifier: ProviderIdentifier,
  incoming: ProviderSourceContribution,
): Promise<Provider>
{
  const [result] = await writer.write([{ requestId: identifier.value, identifier, contribution: incoming }]);
  if (result === undefined || !("provider" in result)) throw new Error("Provider source was refused");
  return result.provider;
}

async function write(recordId: string, phone: string, countryCode?: string): Promise<Provider>
{
  return source({ system: "OVERTURE_GERS", value: recordId }, contribution(recordId, phone, countryCode));
}

beforeAll(async () =>
{
  container = await startElasticsearchEnvironment();
  node = container.node;
  repository = new ElasticsearchProviderRepository(
    node,
    undefined,
    undefined,
    undefined,
    container.indexPrefix,
  );
  alias = providerIndex(container.indexPrefix).alias;
  await repository.initialize();
  database = await startDatabaseEnvironment();
  pool = new pg.Pool({ connectionString: database.connectionUrl("providers_loader_login"), max: 2 });
  writer = new ProviderWriter(pool, repository);
}, 300000);

afterAll(async () =>
{
  await pool?.end();
  await database?.stop();
  await container?.stop();
}, 300000);

describe("Provider exact phone index", () =>
{
  it.each([true, false])(
    "retains one identity in either ninth-digit arrival order (%s)",
    async (shortFirst) =>
    {
      const region = shortFirst ? "20" : "23";
      const short = `+55${region}80000001`;
      const full = `+55${region}980000001`;
      const first = await write(`first-${region}`, shortFirst ? short : full);
      const second = await write(`second-${region}`, shortFirst ? full : short);
      expect(second.providerId).toBe(first.providerId);
      expect(second.sources).toHaveLength(2);
      expect(await repository.read(first.providerId)).toEqual(second);
      expect(second.contactCandidates?.map((contact) => contact.value)).toEqual(
        shortFirst ? [short, full] : [full, short],
      );
    },
  );

  it("unifies a national phone and its international form while keeping the source values", async () =>
  {
    const national = await write("gb-national", "020 7946 0958", "GB");
    const merged = await write("gb-international", "+442079460958");

    expect(merged.providerId).toBe(national.providerId);
    expect(merged.phoneKeys).toEqual(["+442079460958"]);
    expect(merged.contactCandidates?.map((contact) => contact.value)).toEqual([
      "020 7946 0958",
      "+442079460958",
    ]);
    expect(merged.contactCandidates?.[0]?.countryCode).toBe("GB");
    expect(await repository.read(national.providerId)).toEqual(merged);
  });

  it("rejects the removed review fields under the actual strict mapping", async () =>
  {
    const provider = await write("strict", "+552580000001");
    const response = await fetch(`${node}/${alias}/_doc/${provider.providerId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        ...provider.toJSON(),
        phoneKeys: provider.phoneKeys,
        associationStatus: "PENDING",
      }),
    });
    expect(response.status).toBe(400);
    expect(await repository.read(provider.providerId)).toEqual(provider);
    expect(providerIndex().name).toBe("providers-v1");
  });
});

it("leaves out a Places candidate whose name a mandatory excludedNames entry names", async () =>
{
  const regionId = "019b0000-0000-7000-8000-000000000313";
  const location = { city: "São Paulo", regionId };
  async function place(recordId: string, phone: string, name: string)
  {
    const identifier = { system: "GOOGLE_PLACES", value: recordId };
    const origin = { system: identifier.system, recordId };
    const observed = contribution(recordId, phone);
    return source(identifier, {
      ...observed,
      sources: observed.sources.map((entry) => ({ ...entry, ...origin })),
      contactCandidates: observed.contactCandidates?.map((contact) => ({ ...contact, origin })),
      names: [{ value: name, kind: "TRADE", origin }],
    });
  }
  const avoided = await place("places-avoided", "+5520900000060", "Empresa X Hidráulica");
  const other = await place("places-other", "+5520900000061", "Hidráulica Boa Água");
  const choices = [
    { providerId: avoided.providerId, source: "GOOGLE_PLACES" },
    { providerId: other.providerId, source: "GOOGLE_PLACES" },
  ] as const satisfies readonly ProviderDiscoveryCandidate[];
  const criteria = ProviderSearchCriteriaSchema.parse({
    terms: ["hidráulica"],
    excludedNames: ["Empresa X Hidráulica"],
  });
  const preferences = { avoidedProviderIds: [], preferredProviderIds: [] };
  expect(await repository.filterProviderDiscovery(choices, criteria, location, preferences, 5000))
    .toEqual([choices[1]]);
});

it("reads freshly written live identities and evaluates only the Web source record's description", async () =>
{
  const regionId = "019b0000-0000-7000-8000-000000000303";
  const location = { city: "São Paulo", regionId };
  const phone = "+5520900000050";
  const { providerId } = await write("catalog", phone);
  async function record(recordId: string, description: string)
  {
    const identifier = { system: "WEB_SEARCH", value: recordId };
    const origin = { system: identifier.system, recordId };
    const observed = contribution(recordId, phone);
    return source(identifier, {
      ...observed,
      sources: observed.sources.map((entry) => ({ ...entry, ...origin })),
      contactCandidates: observed.contactCandidates?.map((contact) => ({ ...contact, origin })),
      descriptions: [{ value: description, origin }],
      serviceAreas: [{ regionId, status: "DECLARED", origin }],
    });
  }
  await record("residential-page", "Pool maintenance for homes");
  const saved = await record("commercial-page", "Pool maintenance for commercial use");
  expect(saved.providerId).toBe(providerId);
  const place = await write("places-only", "+5520900000051");
  const placeOnlyId = place.providerId;
  const choices = [
    { providerId: place.providerId, source: "GOOGLE_PLACES" },
    { providerId: saved.providerId, source: "WEB_SEARCH", sourceRecordId: "commercial-page" },
    { providerId: saved.providerId, source: "WEB_SEARCH", sourceRecordId: "residential-page" },
  ] as const satisfies readonly ProviderDiscoveryCandidate[];
  const criteria = ProviderSearchCriteriaSchema.parse({
    terms: ["pool maintenance"],
    excludedTerms: ["commercial use"],
  });
  const preferences = { avoidedProviderIds: [], preferredProviderIds: [] };
  expect(await repository.filterProviderDiscovery(choices, criteria, location, preferences, 5000))
    .toEqual([choices[0], choices[2]]);
  expect(
    await repository.filterProviderDiscovery(
      choices,
      { ...criteria, coverage: "DECLARED" },
      location,
      preferences,
      5000,
    ),
  )
    .toEqual([choices[2]]);
  expect(
    await repository.filterProviderDiscovery(
      choices,
      { ...criteria, coverage: "CONFIRMED" },
      location,
      preferences,
      5000,
    ),
  )
    .toEqual([]);
  const avoidance = { ...preferences, avoidedProviderIds: [placeOnlyId, providerId] };
  expect(await repository.filterProviderDiscovery(choices, criteria, location, avoidance, 5000)).toEqual([]);

  const response = await fetch(`${node}/${alias}/_search?allow_partial_search_results=false`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      ...providerDiscoveryQuery(choices, criteria, location, preferences, 5000),
      profile: true,
    }),
  });
  expect(response.ok).toBe(true);
  const profile: unknown = await response.json();
  expect(profile).toHaveProperty("timed_out", false);
  expect(profile).toHaveProperty("profile.shards.0.searches.0.query.0.type");
});

it("admits a Web candidate only when the page names the search city or a neighbor", async () =>
{
  const regionId = "019b0000-0000-7000-8000-000000000321";
  const neighborId = "019b0000-0000-7000-8000-000000000322";
  const location = { city: "Foz do Iguaçu", regionId };
  async function page(recordId: string, phone: string, city?: string)
  {
    const identifier = { system: "WEB_SEARCH", value: recordId };
    const origin = { system: identifier.system, recordId };
    const observed = contribution(recordId, phone);
    const saved = await source(identifier, {
      ...observed,
      sources: observed.sources.map((entry) => ({ ...entry, ...origin })),
      contactCandidates: observed.contactCandidates?.map((contact) => ({ ...contact, origin })),
      descriptions: [{ value: "Infiltration repair", origin }],
      ...(city === undefined ? {} : { locations: [{ city, origin }] }),
    });
    return { providerId: saved.providerId, source: "WEB_SEARCH", sourceRecordId: recordId } as const;
  }
  const unlocated = await page("page-unlocated", "+552090000001");
  const elsewhere = await page("page-elsewhere", "+552090000002", "Belo Horizonte");
  const here = await page("page-here", "+552090000003", "Foz do Iguaçu");
  const neighbor = await page("page-neighbor", "+552090000004", "Santa Terezinha de Itaipu");
  const choices = [
    unlocated,
    elsewhere,
    here,
    neighbor,
  ] as const satisfies readonly ProviderDiscoveryCandidate[];
  const criteria = ProviderSearchCriteriaSchema.parse({ terms: ["infiltration"] });
  const preferences = { avoidedProviderIds: [], preferredProviderIds: [] };
  expect(await repository.filterProviderDiscovery(choices, criteria, location, preferences, 5000))
    .toEqual([here]);
  expect(
    await repository.filterProviderDiscovery(
      choices,
      criteria,
      { ...location, neighboringCities: [{ regionId: neighborId, city: "Santa Terezinha de Itaipu" }] },
      preferences,
      5000,
    ),
  ).toEqual([here, neighbor]);
});
