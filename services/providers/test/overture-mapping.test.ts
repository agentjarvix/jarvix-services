import { describe, expect, it } from "vitest";
import { OvertureParameters } from "../src/application/configurations/overture-configuration.ts";
import {
  OvertureMappingService,
  overtureRegionBoundary,
} from "../src/application/overture/overture-mapping.ts";
import {
  overtureContribution,
  unchangedOvertureContribution,
} from "../src/application/overture/overture-provider-output.ts";
import type {
  OvertureBoundary,
  OverturePlace,
  OvertureTaxonomy,
} from "../src/application/overture/overture-source-contract.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import type { CityRegion } from "../src/domain/repositories/cities/i-cities.ts";
import { parseOverturePlace } from "../src/infrastructure/overture/overture-source-values.ts";
const boundary: OvertureBoundary = {
  municipalityCode: "4108304",
  city: "Foz do Iguaçu",
  contentHash: "fixture",
  bbox: [-54.7, -25.7, -54.3, -25.1],
  polygons: [[
    [[-54.7, -25.7], [-54.3, -25.7], [-54.3, -25.1], [-54.7, -25.1], [-54.7, -25.7]],
    [[-54.6, -25.6], [-54.55, -25.6], [-54.55, -25.55], [-54.6, -25.55], [-54.6, -25.6]],
  ]],
};
const homeCategories = [
  "electrician",
  "plumber",
  "hvac_contractor",
  "cleaning_service",
  "landscaping",
  "moving_company",
];
const roots = ["home_service", "electronics_repair_shop", "welder", "architect"];
const taxonomy: OvertureTaxonomy = {
  version: "2026-09-23.0",
  contentHash: "fixture",
  entries: [
    ...roots.map((code) => ({ code, label: code, hierarchy: [code] })),
    ...homeCategories.map((code) => ({ code, label: code, hierarchy: ["home_service", code] })),
  ],
};
const mapping = new OvertureMappingService();
function place(category = "electrician"): OverturePlace
{
  return {
    id: "gers",
    position: [-54.5, -25.5],
    names: ["Published Name"],
    categoryCodes: [category],
    phones: ["+55 (20) 3000-0000"],
    emails: [],
    links: [],
    addresses: [{
      freeform: "Rua das Flores, 12, Sala 1",
      locality: "Foz do Iguaçu",
      postcode: "85850000",
      region: "PR",
      country: "BR",
    }],
    confidence: null,
    operatingStatus: null,
    contentHash: "raw-source",
  };
}
describe("Overture candidate selection and attributable mapping", () =>
{
  it("compares retained source content independent of assessed release", () =>
  {
    const observedAt = "2026-10-13T00:00:00Z";
    const original = overtureContribution(
      place(),
      "019b0000-0000-7000-8000-000000000001",
      boundary,
      taxonomy,
      "2026-09-23.0",
      observedAt,
    );
    const provider = Provider.fromSource(
      original,
      { system: "GERS", value: "gers" },
      "019b0000-0000-7000-8000-000000000003",
      observedAt,
    );
    const next = overtureContribution(
      place(),
      "019b0000-0000-7000-8000-000000000001",
      boundary,
      taxonomy,
      "2026-10-21.0",
      observedAt,
    );
    expect(unchangedOvertureContribution(provider, next)).toBe(true);
    const legacy = Provider.parse({
      ...provider.toJSON(),
      sources: provider.sources.map((source) => ({ ...source, presence: "ABSENT" })),
    });
    expect(unchangedOvertureContribution(legacy, next)).toBe(true);
    const changed = overtureContribution(
      { ...place(), names: ["Updated"] },
      "019b0000-0000-7000-8000-000000000001",
      boundary,
      taxonomy,
      "2026-10-21.0",
      observedAt,
    );
    expect(unchangedOvertureContribution(provider, changed)).toBe(false);
    expect(unchangedOvertureContribution(null, next)).toBe(false);
  });
  it("decodes a published international city boundary without an IBGE code", () =>
  {
    const city: CityRegion = {
      id: "019b0000-0000-7000-8000-000000000001",
      name: "Toronto",
      kind: "CITY",
      municipalityCode: null,
      countryCode: "CA",
      deleted: false,
      boundaryDigest: null,
    };
    const bytes = Buffer.from(
      "0103000000010000000400000000000000000000000000000000000000000000000000f03f0000000000000000000000000000f03f000000000000f03f00000000000000000000000000000000",
      "hex",
    );
    const decoded = overtureRegionBoundary(city, bytes, "revision-digest");
    expect(decoded).toMatchObject({
      municipalityCode: null,
      city: "Toronto",
      bbox: [0, 0, 1, 1],
      contentHash: "revision-digest",
    });
    expect(() => overtureRegionBoundary(city, Buffer.concat([bytes, Buffer.from([1])]), "revision-digest"))
      .toThrow();
  });
  it("leaves the municipality code out of the location of an international boundary", () =>
  {
    const selectedBoundary = { ...boundary, city: "Toronto", countryCode: "CA" };
    const incoming = {
      ...place(),
      addresses: place().addresses.map((address) => ({ ...address, country: "CA", locality: "Toronto" })),
    };
    const contribution = mapping.contribution(
      incoming,
      "019b0000-0000-7000-8000-000000000001",
      {
        ...selectedBoundary,
        municipalityCode: null,
      },
      taxonomy,
      {
        system: "OVERTURE",
        recordId: incoming.id,
        sourceRelease: "2026-09-23.0",
        producerVersion: 4,
        observedAt: "2026-10-13T00:00:00Z",
        assessedAt: "2026-10-13T00:00:00Z",
        presence: "PRESENT",
        contentHash: "a".repeat(64),
      },
    );
    expect(contribution.locations?.[0]).toMatchObject({ regionId: "019b0000-0000-7000-8000-000000000001" });
    expect(contribution.locations?.[0]).not.toHaveProperty("municipalityCode");
    expect(contribution.locations?.[0]).not.toHaveProperty("municipalityCodeSystem");
  });
  it("requires explicit null for unrestricted acquisition and preserves historical root arrays", () =>
  {
    const parameters = new OvertureParameters("https://stac.overture.fixture/", "4108304", null);
    expect(
      OvertureParameters.parse({ ...OvertureParameters.schema.parse(parameters), municipalityCode: null })
        .municipalityCode,
    ).toBeNull();
    const values = OvertureParameters.schema.parse(parameters);
    expect(OvertureParameters.parse(JSON.parse(JSON.stringify(parameters)))).toEqual(parameters);
    for (const invalid of [undefined, []])
    {
      expect(() => OvertureParameters.parse({ ...values, categoryRoots: invalid })).toThrow();
    }
    expect(OvertureParameters.parse({ ...values, categoryRoots: roots }).categoryRoots).toEqual(roots);
  });

  it.each(
    [
      ["invalid", "US", null],
      ["2025550123", "US", "+12025550123"],
      ["(20) 3000-0000", "BR", "+552030000000"],
      ["552030000000", "BR", "+552030000000"],
      ["+552030000000", "BR", "+552030000000"],
      ["+55 (20) 3000-0000", "BR", "+552030000000"],
      ["+1 (202) 555-0123", "US", "+12025550123"],
      ["+44 20 7946 0958", "GB", "+442079460958"],
      ["+1 (202) 555-0123", "BR", "+12025550123"],
      ["+1.202.555.0123", "US", "+12025550123"],
    ] as const,
  )("maps published phone %s from %s without a Brazilian default", (phone, country, expected) =>
  {
    const incoming: OverturePlace = {
      ...place(),
      phones: [phone],
      addresses: place().addresses.map((address) => ({ ...address, country })),
      position: country === "US" ? [-77.0365, 38.8977] : place().position,
    };
    const source = {
      system: "OVERTURE",
      recordId: incoming.id,
      producerVersion: 1,
      sourceRelease: "2026-09-23.1",
      observedAt: "2026-10-13T00:00:00Z",
      assessedAt: "2026-10-13T00:00:00Z",
      presence: "PRESENT",
    } as const;
    const contribution = mapping.contribution(
      incoming,
      null,
      { ...boundary, countryCode: country },
      taxonomy,
      source,
    );
    expect(
      contribution.contactCandidates?.filter((contact) => contact.kind === "PHONE").map((contact) =>
        contact.value
      ),
    )
      .toEqual(expected === null ? [] : [phone]);
    expect(Provider.phoneKeys(contribution)).toEqual(expected === null ? [] : [expected]);
    expect(
      contribution.contactCandidates?.filter((contact) => contact.kind === "PHONE").map((contact) =>
        contact.countryCode
      ),
    )
      .toEqual(expected === null ? [] : [country]);
    expect(contribution.locations?.[0]?.countryCode).toBe(country);
    expect(contribution.locations?.[0]?.coordinates?.longitude).toBe(incoming.position[0]);
  });
  it("preserves address units and source facts without adding qualification, service coverage or WhatsApp", () =>
  {
    const profile = mapping.contribution(
      place(),
      "019b0000-0000-7000-8000-000000000001",
      boundary,
      taxonomy,
      {
        system: "OVERTURE",
        recordId: "gers",
        presence: "PRESENT",
        producerVersion: 1,
        sourceRelease: "2026-09-23.1",
        observedAt: "2026-09-23T00:00:00Z",
        assessedAt: "2026-09-23T00:00:00Z",
      },
    );
    expect(profile.locations?.[0]).toMatchObject({
      street: "Rua das Flores",
      number: "12",
      unit: "Sala 1",
      municipalityCode: "4108304",
      municipalityCodeSystem: "IBGE",
    });
    expect(profile.names?.[0]?.value).toBe("Published Name");
    expect(profile.contactCandidates?.[0]).toMatchObject({ kind: "PHONE", value: "+55 (20) 3000-0000" });
    expect(profile.services).toBeUndefined();
    expect(profile.serviceAreas).toBeUndefined();
  });
  it("treats optional missing names/taxonomy as unknown and fails unsupported geometry explicitly", () =>
  {
    const raw = {
      id: "gers",
      geometry: { type: "Point", coordinates: [-54.5, -25.5] },
      names: null,
      taxonomy: null,
    };
    const parsed = parseOverturePlace(raw);
    expect(parsed.names).toEqual([]);
    expect(parsed.categoryCodes).toEqual([]);
    expect(() =>
      parseOverturePlace({
        ...raw,
        geometry: { type: "LineString", coordinates: [[-54.5, -25.5], [-54.4, -25.4]] },
      })
    ).toThrow("OVERTURE_GEOMETRY_UNSUPPORTED");
  });
  it("leaves out a location field Overture sends empty instead of failing the canonical fact", () =>
  {
    // A freeform that is only a number has no street text before it; Overture also sends blank names and emails.
    const raw = {
      id: "gers",
      geometry: { type: "Point", coordinates: [-54.5, -25.5] },
      names: { primary: "Published Name", common: { pt: "Outro nome" } },
      taxonomy: { primary: "electrician", hierarchy: ["home_service", "electrician"] },
      addresses: [{ freeform: " 4213", locality: "Foz do Iguaçu", postcode: "85850000", country: "BR" }],
      emails: ["   ", "contact@example.com"],
    };
    const parsed = parseOverturePlace(raw);
    const contribution = overtureContribution(
      parsed,
      "019b0000-0000-7000-8000-000000000001",
      boundary,
      taxonomy,
      "2026-09-23.0",
      "2026-10-13T00:00:00Z",
    );
    const location = contribution.locations?.[0];
    expect(location).toMatchObject({ number: "4213", city: "Foz do Iguaçu", postalCode: "85850000" });
    expect(location).not.toHaveProperty("street");
    expect(
      contribution.contactCandidates?.filter((contact) => contact.kind === "EMAIL").map((contact) =>
        contact.value
      ),
    ).toEqual(["contact@example.com"]);
  });
});
