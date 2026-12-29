import { afterAll, beforeAll, expect, it } from "vitest";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import {
  type ProviderSearchCriteria,
  ProviderSearchCriteriaSchema,
  ProviderSearchLocationSchema,
} from "../src/domain/repositories/provider/provider-operations.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import { providerDocument } from "../src/infrastructure/elasticsearch/provider/provider-document.ts";
import { providerIndex } from "../src/infrastructure/elasticsearch/provider/provider-index.ts";
import fixture from "./fixtures/provider-search.json" with { type: "json" };
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { providerFixtureBulk } from "./support/provider-fixture-bulk.ts";

const providerSearchFixture = {
  ...fixture,
  providers: fixture.providers.map((provider) => Provider.parse(provider)),
  defaultLocation: ProviderSearchLocationSchema.parse(fixture.defaultLocation),
};

let environment: ElasticsearchEnvironment;

let repository: ElasticsearchProviderRepository;

beforeAll(async () =>
{
  environment = await startElasticsearchEnvironment();
  repository = new ElasticsearchProviderRepository(
    environment.node,
    undefined,
    undefined,
    undefined,
    environment.indexPrefix,
  );
  await repository.initialize();
  const body = providerFixtureBulk(providerSearchFixture.providers, environment.indexPrefix);
  const response = await fetch(environment.node + "/_bulk?refresh=true", {
    method: "POST",
    headers: { "content-type": "application/x-ndjson" },
    body,
  });
  expect(response.ok).toBe(true);
});

afterAll(async () =>
{
  await environment.stop();
});

function criteria(terms: readonly string[]): ProviderSearchCriteria
{
  return ProviderSearchCriteriaSchema.parse({ terms });
}

it("ranks source-backed plumbing service ahead of a hardware retailer without qualifying a PHONE", async () =>
{
  const result = await repository.search(
    criteria(["encanador", "instalações hidráulicas", "plumbing"]),
    providerSearchFixture.defaultLocation,
    { results: 10, bytes: 32768 },
    5000,
  );
  for (const hit of result.hits) expect(hit.provider).toBeInstanceOf(Provider);
  const ids = result.hits.map((hit) => hit.provider.providerId);
  expect(ids).toContain(providerSearchFixture.providerKeys["plumbing"]);
  const service = ids.indexOf(providerSearchFixture.providerKeys["plumbing"]);
  const retailer = ids.indexOf(providerSearchFixture.providerKeys["retail_plumb"]);
  if (retailer >= 0) expect(service).toBeLessThan(retailer);
  const plumbing = result.hits.find((hit) =>
    hit.provider.providerId === providerSearchFixture.providerKeys["plumbing"]
  );
  expect(plumbing?.matches.some((match) => match.field === "classifications")).toBe(true);
  expect(plumbing?.uncertainties).toContain("WHATSAPP_UNVERIFIED");
  expect(plumbing?.uncertainties).toContain("CAPABILITY_UNCONFIRMED");
});

it("honors explicit exclusion ahead of a preference and returns stable ties with unique Provider IDs", async () =>
{
  const input = ProviderSearchCriteriaSchema.parse({
    terms: ["plumbing"],
    excludedNames: ["Empresa X Hidráulica"],
    preferredNames: ["Empresa X Hidráulica", "Encanador Retorno"],
  });
  const result = await repository.search(input, providerSearchFixture.defaultLocation, {
    results: 20,
    bytes: 65536,
  }, 5000);
  const replay = await repository.search(input, providerSearchFixture.defaultLocation, {
    results: 20,
    bytes: 65536,
  }, 5000);
  const ids = result.hits.map((hit) => hit.provider.providerId);
  expect(ids).not.toContain(providerSearchFixture.providerKeys["excluded"]);
  expect(ids).toEqual(replay.hits.map((hit) => hit.provider.providerId));
  expect(new Set(ids).size).toBe(ids.length);
});

it("uses declared service-area evidence for an outside office", async () =>
{
  const result = await repository.search(
    ProviderSearchCriteriaSchema.parse({ terms: ["plumbing"], coverage: "DECLARED" }),
    providerSearchFixture.defaultLocation,
    { results: 20, bytes: 65536 },
    5000,
  );
  const outside = result.hits.find((hit) =>
    hit.provider.providerId === providerSearchFixture.providerKeys["outside_area"]
  );
  expect(outside?.matches.some((match) => match.field === "serviceAreas")).toBe(true);
  expect(outside?.uncertainties).toContain("COVERAGE_UNCONFIRMED");
});

async function indexProvider(provider: Provider): Promise<void>
{
  const response = await fetch(
    `${environment.node}/${
      providerIndex(environment.indexPrefix).alias
    }/_doc/${provider.providerId}?refresh=true`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(providerDocument(provider)),
    },
  );
  expect(response.ok).toBe(true);
}

it("ranks coverage and preference independently of contact verification before the discovery limit", async () =>
{
  const base = providerSearchFixture.providers[0];
  if (base === undefined) throw new Error("Missing Provider fixture");
  const source = { system: "PROVIDER_QUALIFICATION", recordId: "ranking-test" };
  const providers = [
    { id: "019b1000-0000-7000-8000-000000000101", kind: "PHONE", verification: false, area: "DECLARED" },
    { id: "019b1000-0000-7000-8000-000000000102", kind: "WHATSAPP", verification: false, area: "DECLARED" },
    { id: "019b1000-0000-7000-8000-000000000103", kind: "PHONE", verification: false, area: "CONFIRMED" },
    { id: "019b1000-0000-7000-8000-000000000104", kind: "WHATSAPP", verification: false, area: "CONFIRMED" },
    { id: "019b1000-0000-7000-8000-000000000105", kind: "WHATSAPP", verification: true, area: "CONFIRMED" },
  ];
  for (const value of providers)
  {
    await indexProvider(Provider.parse({
      ...base.toJSON(),
      providerId: value.id,
      sources: [{ ...base.sources[0], ...source }],
      names: [{ value: value.id.endsWith("105") ? "Preferido" : "Fixture", kind: "TRADE", origin: source }],
      descriptions: [{ value: "rankingtamarindo", origin: source }],
      classifications: [],
      contactCandidates: [{
        kind: value.kind,
        value: "+5520980000001",
        origin: source,
        ...(value.verification
          ? {
            channelVerifications: [{
              channel: "WHATSAPP",
              result: "REGISTERED",
              verifiedAt: "2026-01-01T00:00:00Z",
            }],
          }
          : {}),
      }],
      serviceAreas: [{
        regionId: providerSearchFixture.defaultLocation.regionId,
        status: value.area,
        origin: source,
      }],
      locations: [],
      identifiers: [],
      services: [],
      links: [],
      operatingStatuses: [],
      operatingHours: [],
    }));
  }
  const result = await repository.search(
    criteria(["rankingtamarindo"]),
    providerSearchFixture.defaultLocation,
    {
      results: 1,
      bytes: 65536,
    },
    5000,
  );
  expect(result.hits.map((hit) => hit.provider.providerId)).toEqual([providers[2]?.id]);
  expect(result.reason).toBe("RESULT_LIMIT");
  const complete = await repository.search(
    criteria(["rankingtamarindo"]),
    providerSearchFixture.defaultLocation,
    {
      results: 5,
      bytes: 65536,
    },
    5000,
  );
  expect(complete.hits.map((hit) => hit.provider.providerId)).toEqual([
    providers[2]?.id,
    providers[3]?.id,
    providers[4]?.id,
    providers[0]?.id,
    providers[1]?.id,
  ]);
  const preferred = await repository.search(
    ProviderSearchCriteriaSchema.parse({
      terms: ["rankingtamarindo"],
      preferredNames: ["Preferido"],
    }),
    providerSearchFixture.defaultLocation,
    { results: 5, bytes: 65536 },
    5000,
  );
  expect(preferred.hits.map((hit) => hit.provider.providerId)).toEqual([
    providers[4]?.id,
    providers[2]?.id,
    providers[3]?.id,
    providers[0]?.id,
    providers[1]?.id,
  ]);
});

it("keeps textual relevance ahead of a preferred name", async () =>
{
  const base = providerSearchFixture.providers[0];
  if (base === undefined) throw new Error("Missing Provider fixture");
  const source = { system: "PROVIDER_QUALIFICATION", recordId: "relevance-test" };
  const ids = ["019b1000-0000-7000-8000-000000000111", "019b1000-0000-7000-8000-000000000112"];
  for (const [index, id] of ids.entries())
  {
    await indexProvider(Provider.parse({
      ...base.toJSON(),
      providerId: id,
      sources: [{ ...base.sources[0], ...source }],
      names: [{ value: index === 0 ? "Preferido" : "rankingpanela", kind: "TRADE", origin: source }],
      descriptions: [{ value: "rankingpanela", origin: source }],
      classifications: [],
      contactCandidates: [],
      serviceAreas: [],
      identifiers: [],
      services: [],
      links: [],
      operatingStatuses: [],
      operatingHours: [],
      locations: [{ city: providerSearchFixture.defaultLocation.city, origin: source }],
    }));
  }
  const result = await repository.search(
    ProviderSearchCriteriaSchema.parse({
      terms: ["rankingpanela"],
      preferredNames: ["Preferido"],
    }),
    providerSearchFixture.defaultLocation,
    { results: 2, bytes: 65536 },
    5000,
  );
  expect(result.hits.map((hit) => hit.provider.providerId)).toEqual([ids[1], ids[0]]);
  expect(result.hits[0]?.score).toBeGreaterThan(result.hits[1]?.score ?? Infinity);
});

it("orders equally relevant Providers by the net community balance and sums it with the Case history", async () =>
{
  const base = providerSearchFixture.providers[0];
  if (base === undefined) throw new Error("Missing Provider fixture");
  const source = { system: "TERRAS_ALPHA", recordId: "community-balance" };
  const recommendation = (forCount: number, againstCount: number, lastAt: string) => ({
    origin: source,
    forCount,
    againstCount,
    firstAt: "2026-01-01T00:00:00Z",
    lastAt,
  });
  const scenarios = [
    {
      id: "019b1000-0000-7000-8000-000000000301",
      recommendations: [recommendation(4, 1, "2026-01-02T00:00:00Z")],
    },
    { id: "019b1000-0000-7000-8000-000000000302", recommendations: [] },
    {
      id: "019b1000-0000-7000-8000-000000000303",
      recommendations: [recommendation(0, 2, "2026-11-30T00:00:00Z")],
    },
    {
      id: "019b1000-0000-7000-8000-000000000304",
      recommendations: [recommendation(1, 0, "2026-11-30T00:00:00Z")],
    },
  ];
  for (const scenario of scenarios)
  {
    await indexProvider(Provider.parse({
      ...base.toJSON(),
      providerId: scenario.id,
      sources: [{ ...base.sources[0], ...source }],
      names: [{ value: "Equilibrio", kind: "TRADE", origin: source }],
      descriptions: [{ value: "rankingcommunityyard", origin: source }],
      classifications: [],
      contactCandidates: [],
      serviceAreas: [],
      identifiers: [],
      services: [],
      links: [],
      operatingStatuses: [],
      operatingHours: [],
      locations: [{ city: providerSearchFixture.defaultLocation.city, origin: source }],
      communityRecommendations: scenario.recommendations,
    }));
  }
  const [plus3, none, minus2, plus1] = scenarios.map((scenario) => scenario.id);
  const search = async (signals?: Parameters<typeof repository.search>[4]) =>
    (await repository.search(
      criteria(["rankingcommunityyard"]),
      providerSearchFixture.defaultLocation,
      { results: 10, bytes: 65536 },
      5000,
      signals,
    )).hits.map((hit) => hit.provider.providerId);
  // A balance of +3 is above none, -2 is below none, and recency of the last recommendation changes nothing.
  expect(await search()).toEqual([plus3, plus1, none, minus2]);
  // The Case history and the community balance are one sum: history 5 puts the Provider without
  // recommendations above +3, while history 2 puts it only between +3 and +1.
  expect(
    await search({
      history: [{ providerId: none ?? "", order: 5, tiebreak: 0 }],
      preferredProviderIds: [],
      avoidedProviderIds: [],
    }),
  ).toEqual([none, plus3, plus1, minus2]);
  expect(
    await search({
      history: [{ providerId: none ?? "", order: 2, tiebreak: 0 }],
      preferredProviderIds: [],
      avoidedProviderIds: [],
    }),
  ).toEqual([plus3, none, plus1, minus2]);
});

type RegistrationSearchStatus = Pick<NonNullable<Provider["operatingStatuses"]>[number], "system" | "code">;

interface RegistrationSearchScenario
{
  readonly name: string;
  readonly statuses: readonly RegistrationSearchStatus[] | undefined;
  readonly eligible: boolean;
}

const registrationSearchScenarios: readonly RegistrationSearchScenario[] = [
  {
    name: "active CNPJ registration",
    statuses: [{ system: "CNPJ_REGISTRATION", code: "02" }],
    eligible: true,
  },
  ...["01", "03", "04", "08"].map((code) => ({
    name: `CNPJ registration ${code}`,
    statuses: [{ system: "CNPJ_REGISTRATION", code }],
    eligible: false,
  })),
  { name: "absent registration evidence", statuses: undefined, eligible: true },
  { name: "empty registration evidence", statuses: [], eligible: true },
  {
    name: "another status system",
    statuses: [{ system: "OVERTURE_OPERATION", code: "permanently_closed" }],
    eligible: true,
  },
  {
    name: "active CNPJ and another system with a nonactive code",
    statuses: [{ system: "CNPJ_REGISTRATION", code: "02" }, { system: "OTHER_REGISTRATION", code: "08" }],
    eligible: true,
  },
  {
    name: "nonactive CNPJ and another system with an active code",
    statuses: [{ system: "CNPJ_REGISTRATION", code: "08" }, { system: "OTHER_REGISTRATION", code: "02" }],
    eligible: false,
  },
  {
    name: "both active and nonactive CNPJ evidence",
    statuses: [{ system: "CNPJ_REGISTRATION", code: "02" }, { system: "CNPJ_REGISTRATION", code: "08" }],
    eligible: false,
  },
];

it.each(registrationSearchScenarios)(
  "applies default CNPJ search eligibility to $name while preserving direct reads",
  async ({ statuses, eligible }) =>
  {
    const base = providerSearchFixture.providers[0];
    const source = base?.sources[0];
    if (!base || !source) throw new Error("Missing Provider fixture");
    const origin = { system: source.system, recordId: source.recordId };
    const provider = Provider.parse({
      ...base.toJSON(),
      providerId: "019b1000-0000-7000-8000-000000000130",
      descriptions: [{ value: "registrationguard plumbing", origin }],
      operatingStatuses: statuses?.map((status) => ({ ...status, origin })),
    });
    await indexProvider(provider);
    const result = await repository.search(
      criteria(["registrationguard"]),
      providerSearchFixture.defaultLocation,
      { results: 20, bytes: 65536 },
      5000,
    );
    expect(result.status).toBe("COMPLETE");
    expect(result.hits.map((hit) => hit.provider.providerId)).toEqual(eligible ? [provider.providerId] : []);
    expect(await repository.read(provider.providerId)).toEqual(provider);
  },
);

it("does not use coverage evidence from a different city", async () =>
{
  const base = providerSearchFixture.providers[0];
  if (!base) throw new Error("Missing Provider fixture");
  const source = base.sources[0];
  if (!source) throw new Error("Missing source fixture");
  const origin = { system: source.system, recordId: source.recordId };
  const provider = Provider.parse({
    ...base.toJSON(),
    providerId: "019b1000-0000-7000-8000-000000000100",
    descriptions: [{ value: "nestedguard plumbing", origin }],
    locations: [
      { city: "Foz do Iguaçu", neighborhood: "Centro", origin },
      { city: "Santa Terezinha de Itaipu", neighborhood: "Vila A", origin },
    ],
    contactCandidates: [
      { kind: "PHONE", value: "+554500000100", origin },
      { kind: "WHATSAPP", value: "+554500000101", origin },
    ],
    serviceAreas: [
      { description: "Santa Terezinha de Itaipu", status: "CONFIRMED", origin },
      { description: "Foz do Iguaçu", status: "DECLARED", origin },
    ],
  });
  await indexProvider(provider);
  const limits = { results: 20, bytes: 65536 };
  const input = criteria(["nestedguard"]);
  expect(
    (await repository.search(
      { ...input, coverage: "CONFIRMED" },
      providerSearchFixture.defaultLocation,
      limits,
      5000,
    )).hits,
  ).toEqual([]);
  const possible = await repository.search(input, providerSearchFixture.defaultLocation, limits, 5000);
  expect(possible.hits[0]?.provider.providerId).toBe(provider.providerId);
  expect(
    possible.hits[0]?.matches.filter((match) => match.field === "serviceAreas").map((match) => match.index),
  ).toEqual([1]);
});

it("filters deleted Providers and searches legacy source facts without treating them as absent", async () =>
{
  const base = providerSearchFixture.providers[0];
  if (!base) throw new Error("Missing Provider fixture");
  const source = base.sources[0];
  if (!source) throw new Error("Missing source fixture");
  const origin = { system: source.system, recordId: source.recordId };
  const profile = { ...base.toJSON(), descriptions: [{ value: "eligibilityguard plumbing", origin }] };
  for (
    const provider of [
      Provider.parse({
        ...profile,
        providerId: "019b1000-0000-7000-8000-000000000113",
        deletedAt: base.updatedAt,
      }),
      Provider.parse({
        ...profile,
        providerId: "019b1000-0000-7000-8000-000000000114",
        sources: [{ ...source, presence: "ABSENT" }],
      }),
      Provider.parse({ ...profile, providerId: "019b1000-0000-7000-8000-000000000115" }),
    ]
  ) await indexProvider(provider);
  const result = await repository.search(
    criteria(["eligibilityguard"]),
    providerSearchFixture.defaultLocation,
    { results: 20, bytes: 65536 },
    5000,
  );
  expect(result.hits.map((hit) => hit.provider.providerId)).toEqual([
    "019b1000-0000-7000-8000-000000000114",
    "019b1000-0000-7000-8000-000000000115",
  ]);
  expect(result.hits[0]?.uncertainties).toEqual(result.hits[1]?.uncertainties);
  expect(result.hits[0]?.provider.descriptions).toEqual(profile.descriptions);
  expect(result.hits[0]?.provider.sources[0]?.presence).toBe("ABSENT");
});

it("marks result and whole-profile byte limits explicitly without dropping canonical facts", async () =>
{
  const result = await repository.search(criteria(["plumbing"]), providerSearchFixture.defaultLocation, {
    results: 1,
    bytes: 65536,
  }, 5000);
  expect(result.status).toBe("LIMITED");
  expect(result.reason).toBe("RESULT_LIMIT");
  expect(result.hits).toHaveLength(1);
  const bounded = await repository.search(criteria(["plumbing"]), providerSearchFixture.defaultLocation, {
    results: 20,
    bytes: 1024,
  }, 5000);
  expect(bounded).toMatchObject({ status: "LIMITED", reason: "BYTE_LIMIT", hits: [] });
  expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(1024);
});

it("does not turn timeout, failed shards, malformed responses or HTTP errors into successful absence", async () =>
{
  for (
    const response of [
      { timed_out: true, _shards: { failed: 0 }, hits: { total: { value: 0, relation: "eq" }, hits: [] } },
      { timed_out: false, _shards: { failed: 1 }, hits: { total: { value: 0, relation: "eq" }, hits: [] } },
      {},
    ]
  )
  {
    const adapter = new ElasticsearchProviderRepository(
      environment.node,
      undefined,
      undefined,
      () => Promise.resolve(new Response(JSON.stringify(response), { status: 200 })),
    );
    await expect(
      adapter.search(criteria(["plumbing"]), providerSearchFixture.defaultLocation, {
        results: 5,
        bytes: 16384,
      }, 5000),
    ).rejects.toThrow();
  }
  const unavailable = new ElasticsearchProviderRepository(
    environment.node,
    undefined,
    undefined,
    () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { type: "unavailable_shards_exception" } }), { status: 503 }),
      ),
  );
  await expect(
    unavailable.search(criteria(["plumbing"]), providerSearchFixture.defaultLocation, {
      results: 5,
      bytes: 16384,
    }, 5000),
  ).rejects.toThrow();
  await expect(
    repository.search(criteria(["plumbing"]), providerSearchFixture.defaultLocation, {
      results: 5,
      bytes: 16384,
    }, 0),
  ).rejects.toThrow("deadline");
});

it("discovers a neighborhood through its parent city and rejects conflicting canonical Regions", async () =>
{
  const base = providerSearchFixture.providers[0];
  const source = base?.sources[0];
  if (!base || !source) throw new Error("Missing Provider fixture");
  const origin = { system: source.system, recordId: source.recordId };
  const mapped = Provider.parse({
    ...base.toJSON(),
    providerId: "019b1000-0000-7000-8000-000000000120",
    descriptions: [{ value: "regionguard plumbing", origin }],
    locations: [{ regionId: providerSearchFixture.defaultLocation.regionId, origin }],
  });
  const conflicting = Provider.parse({
    ...mapped.toJSON(),
    providerId: "019b1000-0000-7000-8000-000000000121",
    locations: [{
      regionId: "019b1000-0000-7000-8000-000000009002",
      city: providerSearchFixture.defaultLocation.city,
      origin,
    }],
  });
  await indexProvider(mapped);
  await indexProvider(conflicting);
  const result = await repository.search(criteria(["regionguard"]), providerSearchFixture.defaultLocation, {
    results: 10,
    bytes: 32768,
  }, 5000);
  expect(result.hits.map((hit) => hit.provider.providerId)).toEqual([mapped.providerId]);
  const neighborhood = Provider.parse({
    ...mapped.toJSON(),
    providerId: "019b1000-0000-7000-8000-000000000122",
    locations: [{ regionId: providerSearchFixture.defaultLocation.regionId, neighborhood: "Centro", origin }],
  });
  await indexProvider(neighborhood);
  const neighborhoodLocation = {
    ...providerSearchFixture.defaultLocation,
    regionId: "019b1000-0000-7000-8000-000000009005",
    cityRegionId: providerSearchFixture.defaultLocation.regionId,
    neighborhood: "Centro",
  };
  const specific = await repository.search(
    criteria(["regionguard"]),
    neighborhoodLocation,
    { results: 10, bytes: 32768 },
    5000,
  );
  expect(specific.location).toEqual(neighborhoodLocation);
  expect(specific.hits.map((hit) => hit.provider.providerId)).toEqual([
    mapped.providerId,
    neighborhood.providerId,
  ]);
  expect(specific.hits[0]?.matches).toContainEqual({ field: "locations", index: 0 });
  const area = Provider.parse({
    ...mapped.toJSON(),
    providerId: "019b1000-0000-7000-8000-000000000123",
    descriptions: [{ value: "areaguard plumbing", origin }],
    locations: [],
    serviceAreas: [{ regionId: providerSearchFixture.defaultLocation.regionId, status: "DECLARED", origin }],
  });
  const conflictingArea = Provider.parse({
    ...area.toJSON(),
    providerId: "019b1000-0000-7000-8000-000000000124",
    serviceAreas: [{
      regionId: "019b1000-0000-7000-8000-000000009002",
      description: providerSearchFixture.defaultLocation.city,
      status: "DECLARED",
      origin,
    }],
  });
  await indexProvider(area);
  await indexProvider(conflictingArea);
  const supportedArea = await repository.search(
    { ...criteria(["areaguard"]), coverage: "DECLARED" },
    neighborhoodLocation,
    { results: 10, bytes: 32768 },
    5000,
  );
  expect(supportedArea.hits.map((hit) => hit.provider.providerId)).toEqual([area.providerId]);
});

// Synthetic criteria captured from the directed provider-preference qualification.
it("keeps discovery stable while reflecting the latest conclusive Channel answer as evidence", async () =>
{
  const base = providerSearchFixture.providers[0];
  if (base === undefined || base.sources[0] === undefined) throw new Error("Missing fixture");
  const source = base.sources[0];
  const sourceOrigin = { system: source.system, recordId: source.recordId };
  const first = { system: "PROVIDER_QUALIFICATION", recordId: "first" };
  const second = { system: "PROVIDER_QUALIFICATION", recordId: "second" };
  const qualification = { ...source, ...first };
  const otherQualification = { ...source, ...second };
  const candidate = { kind: "PHONE", value: "+5520980000001", origin: sourceOrigin };
  const registered = {
    kind: "PHONE",
    value: candidate.value,
    origin: first,
    channelVerifications: [{ channel: "WHATSAPP", result: "REGISTERED", verifiedAt: "2026-01-01T00:00:00Z" }],
  };
  const unregistered = {
    kind: "PHONE",
    value: candidate.value,
    origin: second,
    channelVerifications: [{
      channel: "WHATSAPP",
      result: "UNREGISTERED",
      verifiedAt: "2026-02-01T00:00:00Z",
    }],
  };
  const again = {
    ...registered,
    channelVerifications: [{ channel: "WHATSAPP", result: "REGISTERED", verifiedAt: "2026-03-01T00:00:00Z" }],
  };
  const profile = (contacts: unknown) =>
    Provider.parse({
      ...base.toJSON(),
      providerId: "019b1000-0000-7000-8000-000000000199",
      sources: [source, qualification, otherQualification],
      descriptions: [{ value: "verificationcycle plumbing", origin: sourceOrigin }],
      contactCandidates: contacts,
    });
  const search = async () =>
    repository.search(
      criteria(["verificationcycle"]),
      providerSearchFixture.defaultLocation,
      { results: 1, bytes: 65536 },
      5000,
    );
  for (
    const [contacts, found] of [
      [[candidate], false],
      [[candidate, registered], true],
      [[candidate, registered, unregistered], false],
      [[candidate, registered, unregistered, { ...registered, value: "+5520980000002" }], true],
      [[candidate, registered, unregistered, again], true],
    ] as const
  )
  {
    const provider = profile(contacts);
    await indexProvider(provider);
    expect(await repository.read(provider.providerId)).toEqual(provider);
    const result = await search();
    expect(result.hits.map((hit) => hit.provider.providerId)).toEqual([provider.providerId]);
    expect(result.hits[0]?.uncertainties.includes("WHATSAPP_UNVERIFIED")).toBe(!found);
  }
});
