import { ProviderStorageError } from "../../../domain/exceptions/provider/provider-storage-error.ts";
import {
  type ProviderDiscoveryCandidate,
  type ProviderSearchCriteria,
  type ProviderSearchHit,
  type ProviderSearchLimits,
  type ProviderSearchLocation,
  type ProviderSearchMatch,
  ProviderSearchMatchSchema,
  type ProviderSearchPreferences,
  type ProviderSearchResult,
  ProviderSearchResultSchema,
  type ProviderSearchSignals,
} from "../../../domain/repositories/provider/provider-operations.ts";
import { hasVerifiedWhatsApp, readProviderDocument } from "./provider-document.ts";

type SearchClause = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown>
{
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown>
{
  if (!isRecord(value))
  {
    throw new ProviderStorageError("Provider search returned a malformed transport object");
  }
  return value;
}

function array(value: unknown): readonly unknown[]
{
  if (!Array.isArray(value))
  {
    throw new ProviderStorageError("Provider search returned a malformed transport array");
  }
  return value;
}

function nested(path: string, name: string, query: SearchClause, boost = 1): SearchClause
{
  return {
    nested: {
      path,
      query,
      score_mode: "max",
      boost,
      inner_hits: { name, size: 20, _source: false },
    },
  };
}

function phrase(field: string, value: string): SearchClause
{
  return { match_phrase: { [field]: value } };
}

function textMatch(field: string, terms: readonly string[]): SearchClause
{
  return {
    bool: {
      minimum_should_match: 1,
      should: terms.flatMap((term) => [
        { match_phrase: { [field]: { query: term, boost: 2 } } },
        { match: { [field]: { query: term, operator: "and", fuzziness: "AUTO", prefix_length: 1 } } },
      ]),
    },
  };
}

function searchRegionIds(location: ProviderSearchLocation): string[]
{
  const regionIds = location.cityRegionId === undefined
    ? [location.regionId]
    : [location.regionId, location.cityRegionId];
  regionIds.push(...(location.neighboringCities ?? []).map((city) => city.regionId));
  return regionIds;
}

/** An office in the search city or a neighbor the search admits, by region or, without one, by city name. */
function officeFilter(location: ProviderSearchLocation): SearchClause
{
  return {
    bool: {
      minimum_should_match: 1,
      should: [
        { terms: { "locations.regionId": searchRegionIds(location) } },
        {
          bool: {
            must_not: [{ exists: { field: "locations.regionId" } }],
            filter: [{
              bool: {
                minimum_should_match: 1,
                should: [
                  location.city,
                  ...(location.neighboringCities ?? []).map((city) => city.city),
                ].map((city) => phrase("locations.city", city)),
              },
            }],
          },
        },
      ],
    },
  };
}

function serviceAreaFilter(
  location: ProviderSearchLocation,
  coverage: ProviderSearchCriteria["coverage"],
): SearchClause
{
  return {
    bool: {
      filter: [
        {
          bool: {
            minimum_should_match: 1,
            should: [
              { terms: { "serviceAreas.regionId": searchRegionIds(location) } },
              {
                bool: {
                  must_not: [{ exists: { field: "serviceAreas.regionId" } }],
                  filter: [{
                    bool: {
                      minimum_should_match: 1,
                      should: [
                        location.city,
                        ...(location.neighboringCities ?? []).map((city) => city.city),
                      ].map((city) => phrase("serviceAreas.description", city)),
                    },
                  }],
                },
              },
            ],
          },
        },
        ...(coverage === "CONFIRMED" ? [{ term: { "serviceAreas.status": "CONFIRMED" } }] : []),
      ],
    },
  };
}

function excludedProviderNames(names: readonly string[]): SearchClause[]
{
  return names.map((name) => ({
    nested: { path: "names", query: phrase("names.value", name) },
  }));
}

function excludedPhrases(field: string, terms: readonly string[]): SearchClause[]
{
  return terms.map((term) => phrase(field, term));
}

function avoidedProviders(preferences?: ProviderSearchPreferences): SearchClause[]
{
  return preferences === undefined || preferences.avoidedProviderIds.length === 0
    ? []
    : [{ terms: { providerId: preferences.avoidedProviderIds } }];
}

/** Evaluate each written source record against its own evidence in the canonical index. */
export function providerDiscoveryQuery(
  candidates: readonly ProviderDiscoveryCandidate[],
  criteria: ProviderSearchCriteria,
  location: ProviderSearchLocation,
  preferences: ProviderSearchPreferences,
  timeoutMs: number,
): SearchClause
{
  const filters = criteria.coverage === "POSSIBLE" ? [] : [{
    nested: {
      path: "serviceAreas",
      score_mode: "none",
      query: serviceAreaFilter(location, criteria.coverage),
    },
  }];
  const web = excludedProviderNames(criteria.excludedNames);
  return {
    size: new Set(candidates.map(({ providerId }) => providerId)).size,
    _source: false,
    track_total_hits: false,
    timeout: `${String(timeoutMs)}ms`,
    query: {
      bool: {
        filter: [
          ...filters,
          {
            bool: {
              minimum_should_match: 1,
              should: candidates.map((candidate, index) => ({
                bool: {
                  _name: String(index),
                  filter: [
                    { term: { providerId: candidate.providerId } },
                    ...(candidate.source === "GOOGLE_PLACES" ? [] : [{
                      bool: {
                        minimum_should_match: 1,
                        should: [
                          {
                            nested: { path: "locations", score_mode: "none", query: officeFilter(location) },
                          },
                          {
                            nested: {
                              path: "serviceAreas",
                              score_mode: "none",
                              query: serviceAreaFilter(location, "POSSIBLE"),
                            },
                          },
                        ],
                      },
                    }, {
                      nested: {
                        path: "descriptions",
                        score_mode: "none",
                        query: {
                          bool: {
                            filter: [
                              { term: { "descriptions.origin.system": "WEB_SEARCH" } },
                              { term: { "descriptions.origin.recordId": candidate.sourceRecordId } },
                            ],
                            must_not: excludedPhrases("descriptions.value", criteria.excludedTerms),
                          },
                        },
                      },
                    }]),
                  ],
                  must_not: web,
                },
              })),
            },
          },
        ],
        must_not: [{ exists: { field: "deletedAt" } }, ...avoidedProviders(preferences)],
      },
    },
  };
}

export function eligibleProviderDiscovery<Choice>(
  value: unknown,
  candidates: readonly Choice[],
): Choice[]
{
  const response = record(value);
  if (response["timed_out"] !== false)
  {
    throw new ProviderStorageError("Provider discovery evaluation timed out", true);
  }
  const matched = new Set(
    array(record(response["hits"])["hits"]).flatMap(
      (hit) => array(record(hit)["matched_queries"]),
    ),
  );
  return candidates.filter((_, index) => matched.has(String(index)));
}

/** All geography, status and text constraints operate on one nested fact at a time. */
export function providerSearchQuery(
  criteria: ProviderSearchCriteria,
  location: ProviderSearchLocation,
  limits: ProviderSearchLimits,
  timeoutMs: number,
  signals?: ProviderSearchSignals,
): SearchClause
{
  const office = nested("locations", "office", officeFilter(location));
  const areaFilter = serviceAreaFilter(location, criteria.coverage);
  const area = nested("serviceAreas", "area", areaFilter);
  const fields = [
    { path: "names", field: "names.value", boost: 3 },
    { path: "descriptions", field: "descriptions.value", boost: 8 },
    { path: "classifications", field: "classifications.description", boost: 6 },
  ];
  const relevance = fields.map(({ path, field, boost }) =>
    nested(path, `text_${path}`, {
      bool: {
        must: [textMatch(field, criteria.terms)],
        must_not: excludedPhrases(field, criteria.excludedTerms),
      },
    }, boost)
  );
  return {
    size: limits.results + 1,
    timeout: `${String(Math.max(1, Math.floor(timeoutMs)))}ms`,
    track_total_hits: true,
    sort: [
      { _score: "desc" },
      {
        "serviceAreas.status": {
          order: "asc",
          missing: "_last",
          mode: "min",
          nested: { path: "serviceAreas", filter: areaFilter },
        },
      },
      {
        _script: {
          type: "number",
          order: "desc",
          script: {
            source:
              "def id = doc['providerId'].value; def history = params.history.containsKey(id) ? params.history[id] : 0;"
              + " def community = doc['communityBalance'].size() == 0 ? 0 : doc['communityBalance'].value;"
              + " return history + community;",
            params: {
              history: Object.fromEntries(
                (signals?.history ?? []).map((entry) => [entry.providerId, entry.order]),
              ),
            },
          },
        },
      },
      ...(signals === undefined ? [] : [{
        _script: {
          type: "number",
          order: "desc",
          script: {
            source: "return params.preferred.contains(doc['providerId'].value) ? 1 : 0;",
            params: { preferred: signals.preferredProviderIds },
          },
        },
      }]),
      {
        _script: {
          type: "number",
          order: "desc",
          script: {
            source:
              "def id = doc['providerId'].value; return params.tiebreak.containsKey(id) ? params.tiebreak[id] : 0;",
            params: {
              tiebreak: Object.fromEntries(
                (signals?.history ?? []).map((entry) => [entry.providerId, entry.tiebreak]),
              ),
            },
          },
        },
      },
      ...(criteria.preferredNames.length === 0 ? [] : [{
        _script: {
          type: "number",
          order: "asc",
          script: { source: "0" },
          nested: {
            path: "names",
            filter: {
              bool: {
                minimum_should_match: 1,
                should: criteria.preferredNames.map((name) => phrase("names.value", name)),
              },
            },
          },
        },
      }]),
      { providerId: "asc" },
    ],
    query: {
      bool: {
        filter: [
          {
            bool: {
              minimum_should_match: 1,
              should: criteria.coverage === "POSSIBLE" ? [office, area] : [area],
            },
          },
        ],
        must: [{ bool: { minimum_should_match: 1, should: relevance } }],
        must_not: [
          { exists: { field: "deletedAt" } },
          ...avoidedProviders(signals),
          {
            nested: {
              path: "operatingStatuses",
              query: {
                bool: {
                  filter: [{ term: { "operatingStatuses.system": "CNPJ_REGISTRATION" } }],
                  must_not: [{ term: { "operatingStatuses.code": "02" } }],
                },
              },
            },
          },
          ...excludedProviderNames(criteria.excludedNames),
        ],
      },
    },
  };
}

export function providerSearchResult(
  value: unknown,
  location: ProviderSearchLocation,
  limits: ProviderSearchLimits,
): ProviderSearchResult
{
  const response = record(value);
  if (response["timed_out"] !== false || record(response["_shards"])["failed"] !== 0)
  {
    throw new ProviderStorageError("Provider search did not return a complete valid shard response", true);
  }
  const entries = record(response["hits"]);
  const total = record(entries["total"]);
  const count = total["value"];
  if (total["relation"] !== "eq" || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
  {
    throw new ProviderStorageError("Provider search total is invalid");
  }
  const hits: ProviderSearchHit[] = [];
  let reason: ProviderSearchResult["reason"] = count > limits.results ? "RESULT_LIMIT" : null;
  for (const raw of array(entries["hits"]))
  {
    const entry = record(raw);
    const provider = readProviderDocument(entry["_source"]);
    const score = entry["_score"];
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0)
    {
      throw new ProviderStorageError("Provider search score is invalid");
    }
    if (
      provider.deletedAt !== undefined
      || hits.some((hit) => hit.provider.providerId === provider.providerId)
    ) throw new ProviderStorageError("Provider search returned an ineligible or duplicate identity");
    if (hits.length >= limits.results) break;
    const matches: ProviderSearchMatch[] = [];
    for (const group of Object.values(record(entry["inner_hits"])))
    {
      for (const rawMatch of array(record(record(group)["hits"])["hits"]))
      {
        const match = record(record(rawMatch)["_nested"]);
        const reference = { field: match["field"], index: match["offset"] };
        const result = ProviderSearchMatchSchema.safeParse(reference);
        if (!result.success)
        {
          throw new ProviderStorageError("Provider search returned invalid evidence references");
        }
        if (!matches.some((value) => value.field === result.data.field && value.index === result.data.index))
        {
          matches.push(result.data);
        }
      }
    }
    const uncertainties: ProviderSearchHit["uncertainties"][number][] = ["CAPABILITY_UNCONFIRMED"];
    if (
      !matches.some((match) =>
        match.field === "serviceAreas" && provider.serviceAreas?.[match.index]?.status === "CONFIRMED"
      )
    ) uncertainties.push("COVERAGE_UNCONFIRMED");
    if (
      !hasVerifiedWhatsApp(provider)
    ) uncertainties.push("WHATSAPP_UNVERIFIED");
    const hit: ProviderSearchHit = { provider, score, matches, uncertainties };
    const bounded = { status: "LIMITED", location, hits: [...hits, hit], reason: "RESULT_LIMIT" };
    if (Buffer.byteLength(JSON.stringify(bounded), "utf8") > limits.bytes)
    {
      reason = "BYTE_LIMIT";
      break;
    }
    hits.push(hit);
  }
  const result = ProviderSearchResultSchema.parse({
    status: reason === null ? "COMPLETE" : "LIMITED",
    location,
    hits,
    reason,
  });
  return { ...result, hits };
}
