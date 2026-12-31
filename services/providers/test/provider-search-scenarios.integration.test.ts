import { afterAll, beforeAll, expect, it } from "vitest";
import { ProviderSearch } from "../src/application/providers/provider-search.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import type { CityRegion } from "../src/domain/repositories/cities/i-cities.ts";
import {
  type ProviderSearchCriteria,
  ProviderSearchCriteriaSchema,
  ProviderSearchResultSchema,
} from "../src/domain/repositories/provider/provider-operations.ts";
import { ElasticsearchProviderRepository } from "../src/infrastructure/elasticsearch/provider/elasticsearch-provider-repository.ts";
import fixture from "./fixtures/provider-search.json" with { type: "json" };
import {
  type ElasticsearchEnvironment,
  startElasticsearchEnvironment,
} from "./support/elasticsearch-environment.ts";
import { providerFixtureBulk } from "./support/provider-fixture-bulk.ts";

/**
 * Provider Search, the 22 frozen scenarios of the spec's table, against a real Elasticsearch and the service's own
 * search. The criteria are what a model would send for each request, copied from Jarvix's own run of the same
 * scenarios; the fixture freezes the acceptable and rejected Providers and the ranking before any run.
 */
const providerSearchScenarioCriteria: Readonly<Record<string, ProviderSearchCriteria>> = {
  P01: ProviderSearchCriteriaSchema.parse({
    terms: ["encanador", "instalações hidráulicas", "plumbing", "torneira"],
  }),
  P02: ProviderSearchCriteriaSchema.parse({
    terms: [
      "limpeza de ar-condicionado",
      "higienização de ar condicionado",
      "manutenção de ar condicionado",
      "HVAC",
    ],
    excludedTerms: ["automotivo", "veicular"],
  }),
  P03: ProviderSearchCriteriaSchema.parse({
    terms: ["manutenção de ar condicionado", "refrigeração", "HVAC service"],
    excludedTerms: ["automotivo", "veicular"],
  }),
  P04: ProviderSearchCriteriaSchema.parse({ terms: ["eletricista", "manutenção elétrica", "electrician"] }),
  P05: ProviderSearchCriteriaSchema.parse({ terms: ["desentupimento de pia", "desentupidora", "plumbing"] }),
  P06: ProviderSearchCriteriaSchema.parse({
    terms: ["infiltração", "impermeabilização", "waterproofing", "telhado", "instalações hidráulicas"],
  }),
  P07: ProviderSearchCriteriaSchema.parse({ terms: ["conserto de telhado", "goteira", "roofing repair"] }),
  P08: ProviderSearchCriteriaSchema.parse({ terms: ["chaveiro", "locksmith"] }),
  P09: ProviderSearchCriteriaSchema.parse({
    terms: ["manutenção de portão eletrônico", "automação de portões", "garage door service"],
  }),
  P10: ProviderSearchCriteriaSchema.parse({ terms: ["montagem de móveis", "montador de móveis"] }),
  P11: ProviderSearchCriteriaSchema.parse({
    terms: ["conserto de máquina de lavar", "assistência de eletrodomésticos", "appliance repair"],
    excludedTerms: ["lava car", "automotivo"],
  }),
  P12: ProviderSearchCriteriaSchema.parse({ terms: ["controle de pragas", "dedetização", "pest control"] }),
  P13: ProviderSearchCriteriaSchema.parse({ terms: ["poda de árvores", "jardinagem", "landscaping"] }),
  P14: ProviderSearchCriteriaSchema.parse({
    terms: ["limpeza pós-obra", "limpeza depois de reforma", "home cleaning"],
  }),
  P15: ProviderSearchCriteriaSchema.parse({
    terms: ["encanador", "plumbing"],
    location: { city: "Foz do Iguaçu" },
    preferredNames: ["Serviços União"],
  }),
  P16: ProviderSearchCriteriaSchema.parse({
    terms: ["encanador", "plumbing"],
    location: { city: "Santa Terezinha de Itaipu" },
  }),
  P17: ProviderSearchCriteriaSchema.parse({
    terms: ["manutenção hidráulica", "encanador", "plumbing"],
    location: { city: "Foz do Iguaçu" },
  }),
  // The criteria captured from the directed provider-preference qualification, plus a term the excluded Provider also
  // matches, so the exclusion is what keeps it out.
  P18: ProviderSearchCriteriaSchema.parse({
    terms: [
      "encanador",
      "encanamento",
      "hidráulica residencial",
      "reparo de torneira",
      "vazamento torneira pia",
      "plumber",
      "faucet repair",
    ],
    excludedTerms: ["Empresa X Hidráulica"],
    excludedNames: ["Empresa X Hidráulica"],
    preferredNames: ["Encanador Retorno"],
  }),
  // The request's own wording, typos included, beside the normalized term a model adds.
  P19: ProviderSearchCriteriaSchema.parse({ terms: ["incanador", "tornera pingano", "encanador"] }),
  P20: ProviderSearchCriteriaSchema.parse({
    terms: ["conserto de torneira", "encanador", "instalações hidráulicas"],
  }),
  P21: ProviderSearchCriteriaSchema.parse({
    terms: ["afinação de piano", "restauração de piano", "piano tuning"],
    excludedTerms: ["eletrodoméstico"],
  }),
  P22: ProviderSearchCriteriaSchema.parse({ terms: ["encanador"], location: { city: "Vila das Nuvens" } }),
};

const regions: readonly CityRegion[] = fixture.regions.map((region) => ({
  id: region.id,
  name: region.name,
  kind: region.kind === "CITY" ? "CITY" : region.kind === "STATE" ? "STATE" : "COUNTRY",
  municipalityCode: null,
  countryCode: "BR",
  deleted: false,
  boundaryDigest: null,
}));
const unknownCityId = "019b1000-0000-7000-8000-00000000ffff";

let environment: ElasticsearchEnvironment;
let search: ProviderSearch;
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
  const response = await fetch(environment.node + "/_bulk?refresh=true", {
    method: "POST",
    headers: { "content-type": "application/x-ndjson" },
    body: providerFixtureBulk(
      fixture.providers.map((provider) => Provider.parse(provider)),
      environment.indexPrefix,
    ),
  });
  expect(response.ok).toBe(true);
  search = new ProviderSearch({
    providers: repository,
    cities: {
      readRegions: (ids) => Promise.resolve(regions.filter(({ id }) => ids.includes(id))),
      readBoundaries: () => Promise.resolve([]),
      classifyPoints: () => Promise.resolve([]),
      readNeighboringCities: () => Promise.resolve([]),
    },
    cityLoads: { request: () => Promise.resolve() },
    history: {
      record: () => Promise.resolve(),
      erasePerson: () => Promise.resolve(),
      eraseGroup: () => Promise.resolve(),
      eraseAgent: () => Promise.resolve(),
      eraseTenant: () => Promise.resolve(),
      setPreference: () => Promise.resolve(),
      preferences: () => Promise.resolve({ preferredProviderIds: [], avoidedProviderIds: [] }),
      read: () =>
        Promise.resolve({
          contributions: new Map(),
          anonymous: new Map(),
          closedProviderIds: [],
          refusedProviderIds: [],
        }),
    },
    live: {
      places: { search: () => Promise.resolve({ status: "QUOTA_EXHAUSTED" }) },
      writer: { write: () => Promise.resolve([]) },
    },
    web: { read: () => Promise.resolve({ status: "UNAVAILABLE", candidates: [], phonesCut: 0 }) },
    liveShare: { admit: () => Promise.resolve("ADMITTED") },
    logger: { info: () => undefined, warn: () => undefined },
  });
}, 300000);

afterAll(async () =>
{
  await environment.stop();
});

it.each(fixture.scenarios.map((scenario) => scenario.id))("%s", async (scenarioId) =>
{
  const scenario = fixture.scenarios.find((entry) => entry.id === scenarioId);
  const criteria = providerSearchScenarioCriteria[scenarioId];
  if (scenario === undefined || criteria === undefined)
  {
    throw new Error(`Scenario ${scenarioId} is unavailable`);
  }
  const explicitCity = criteria.location?.city ?? fixture.defaultLocation.city;
  const expectedRegionId = regions.find((region) => region.name === explicitCity)?.id;
  const clarifies = "expectedLocationClarification" in scenario
    && scenario.expectedLocationClarification;
  const { result } = await search.execute({
    operationId: `scenario-${scenarioId}`,
    criteria,
    place: { cityRegionId: clarifies ? unknownCityId : (expectedRegionId ?? unknownCityId) },
    limits: { results: 20, bytes: 65536 },
    audience: {
      scope: { platformId: "app", tenantId: "customer-a", agentId: "tenant" },
      requester: { kind: "PERSON", id: "person-1" },
      groupId: null,
    },
    deadline: Date.now() + 30000,
  });
  ProviderSearchResultSchema.parse(result);
  if (clarifies)
  {
    // P22: an unknown city is a clarification, never a search of the requester's city.
    expect(result.status).toBe("CLARIFICATION_REQUIRED");
    expect(result.hits).toEqual([]);
    return;
  }
  expect(result.location?.regionId).toBe(expectedRegionId);
  const hitIds = result.hits.map((hit) => hit.provider.providerId);
  if ("expectedEmpty" in scenario && scenario.expectedEmpty)
  {
    // P21: an honest empty result, never broadened to the neighboring cities.
    expect(result.status).toBe("COMPLETE");
    expect(hitIds).toEqual([]);
    expect(result.location?.neighboringCities).toBeUndefined();
    return;
  }
  // Among the frozen candidates the search returns, an acceptable one ranks first, and the ranking holds wherever
  // both Providers occur.
  const decided = hitIds.find((id) =>
    scenario.acceptableProviderIds.some((acceptable) => acceptable === id)
    || scenario.rejectedProviderIds.some((rejected) => rejected === id)
  );
  expect(scenario.acceptableProviderIds).toContain(decided);
  for (const order of scenario.ranking)
  {
    const before = hitIds.indexOf(order.before);
    const after = hitIds.indexOf(order.after);
    if (before >= 0 && after >= 0) expect(before).toBeLessThan(after);
  }
  if ("expectedCoverageEvidenceProviderId" in scenario)
  {
    expect(hitIds).toContain(scenario.expectedCoverageEvidenceProviderId);
  }
  if (scenarioId === "P18")
  {
    for (const rejected of scenario.rejectedProviderIds) expect(hitIds).not.toContain(rejected);
  }
  // A candidate never claims a capability or a WhatsApp the evidence does not give.
  for (const hit of result.hits) expect(hit.uncertainties.length).toBeGreaterThan(0);
}, 120000);
