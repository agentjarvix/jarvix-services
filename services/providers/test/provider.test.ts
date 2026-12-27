import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ProviderLocationSchema } from "../src/domain/entities/provider/provider-facts.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import {
  communityBalance,
  providerDocument,
  readProviderDocument,
} from "../src/infrastructure/elasticsearch/provider/provider-document.ts";
import {
  providerIndex,
  providerIndexVersion,
} from "../src/infrastructure/elasticsearch/provider/provider-index.ts";
const {
  alias: providerIndexAlias,
  name: providerIndexName,
  template: providerIndexTemplate,
} = providerIndex();

const origin = { system: "RECEITA_FEDERAL", recordId: "00123456000190" };

const source = {
  ...origin,
  observedAt: "2026-10-01T00:00:00Z",
  assessedAt: "2026-10-11T00:00:00Z",
  producerVersion: 1,
  presence: "PRESENT",
  sourceRelease: "2026-09",
} satisfies Provider["sources"][number];

export const provider: Provider = Provider.parse({
  providerId: "0199c19a-0000-7000-8000-000000000001",
  createdAt: "2026-10-11T00:00:00Z",
  updatedAt: "2026-10-11T00:00:00Z",
  identifiers: [{ system: "CNPJ", value: "00123456000190" }],
  sources: [source],
  names: [{ value: "Example establishment", kind: "LEGAL", origin }],
  classifications: [{ system: "CNAE", code: "4321500", description: "Electrical installation", origin }],
  locations: [{
    countryCode: "BR",
    stateCode: "PR",
    city: "Foz do Iguaçu",
    municipalityCode: "7563",
    municipalityCodeSystem: "RECEITA_FEDERAL",
    origin,
  }],
  contactCandidates: [{ kind: "PHONE", value: "+554500000000", origin }],
  operatingStatuses: [{ system: "CNPJ_REGISTRATION", code: "02", origin }],
});

const MappingSchema = z.object({ properties: z.record(z.string(), z.unknown()) });

describe("canonical Provider contract", () =>
{
  it("retains a known location unit and its exact keyword mapping as an attributable published fact", () =>
  {
    const location = ProviderLocationSchema.parse({
      origin,
      street: "Fixture street",
      number: "10",
      unit: "Suite 2",
    });
    expect(location.unit).toBe("Suite 2");
    expect(providerIndexTemplate.template.mappings.properties.locations.properties.unit.type).toBe("keyword");
    expect(ProviderLocationSchema.parse({ origin }).unit).toBeUndefined();
  });
  it("round-trips attributable registry facts without inventing qualification", () =>
  {
    expect(Provider.parse(JSON.parse(JSON.stringify(provider)))).toEqual(provider);
    expect(provider.services).toBeUndefined();
    expect(provider.serviceAreas).toBeUndefined();
    expect(provider.contactCandidates?.[0]?.channelVerifications).toBeUndefined();
    expect(provider.deletedAt).toBeUndefined();
  });
  it.each(["2026-09", "2026-09-23.0", "release-42", "v1.alpha/edition-B", "2026-13", "  custom-release  "])(
    "preserves the opaque publication identifier %s without source-specific validation or normalization",
    (sourceRelease) =>
    {
      const profile = { ...provider.toJSON(), sources: [{ ...source, sourceRelease }] };
      expect(Provider.parse(JSON.parse(JSON.stringify(profile)))).toEqual(profile);
    },
  );
  it.each(["", " ", "\n\t", "\u00a0\u2003", 42, null])(
    "rejects blank or non-string publication identifiers %#",
    (sourceRelease) =>
    {
      expect(
        Provider.schema.safeParse({ ...provider.toJSON(), sources: [{ ...source, sourceRelease }] }).success,
      ).toBe(
        false,
      );
    },
  );
  it("leaves an unknown source publication absent", () =>
  {
    const { sourceRelease, ...withoutRelease } = source;
    expect(sourceRelease).toBeDefined();
    const profile = { ...provider.toJSON(), sources: [withoutRelease] };
    expect(Provider.parse(profile)).toEqual(profile);
    expect(Provider.parse(profile).sources[0]).not.toHaveProperty("sourceRelease");
  });
  it("distinguishes Channel outcomes and keeps them on qualification", () =>
  {
    const verification = {
      channel: "WHATSAPP",
      result: "REGISTERED",
      verifiedAt: "2026-11-21T00:00:00.000Z",
    };
    const qualificationOrigin = { system: "PROVIDER_QUALIFICATION", recordId: "phone-1" };
    const recommendation = {
      origin,
      forCount: 2,
      againstCount: 1,
      firstAt: "2023-01-19T00:00:00.000Z",
      lastAt: "2023-02-19T00:00:00.000Z",
    };
    const profile = {
      ...provider.toJSON(),
      sources: [...provider.sources, { ...source, ...qualificationOrigin }],
      communityRecommendations: [recommendation],
      contactCandidates: [
        { kind: "PHONE", value: "+554500000000", origin },
        {
          kind: "PHONE",
          value: "+554500000000",
          origin: qualificationOrigin,
          channelVerifications: [verification],
        },
      ],
    };
    expect(Provider.parse(JSON.parse(JSON.stringify(profile))).toJSON()).toEqual(profile);
    expect(
      Provider.schema.safeParse({
        ...profile,
        communityRecommendations: [{ ...recommendation, forCount: -1 }],
      }).success,
    ).toBe(false);
    expect(
      Provider.schema.safeParse({
        ...profile,
        communityRecommendations: [{ ...recommendation, origin: { system: "OTHER", recordId: "1" } }],
      }).success,
    ).toBe(false);
    expect(
      Provider.schema.safeParse({
        ...profile,
        contactCandidates: [{
          ...profile.contactCandidates[1],
          channelVerifications: [{ ...verification, result: "INDETERMINATE" }],
        }],
      }).success,
    ).toBe(false);
    for (const result of ["REGISTERED", "UNREGISTERED"])
    {
      expect(
        Provider.schema.safeParse({
          ...profile,
          contactCandidates: [{
            ...profile.contactCandidates[1],
            channelVerifications: [{ ...verification, result }],
          }],
        }).success,
      ).toBe(true);
      expect(
        Provider.schema.safeParse({
          ...profile,
          contactCandidates: [{
            ...profile.contactCandidates[0],
            channelVerifications: [{ ...verification, result }],
          }],
        }).success,
      ).toBe(false);
    }
    expect(readProviderDocument(providerDocument(Provider.parse(profile)))).toEqual(Provider.parse(profile));
  });

  it("derives the community balance from the current counts of every origin", () =>
  {
    const recommendation = {
      origin,
      forCount: 4,
      againstCount: 1,
      firstAt: "2023-01-19T00:00:00.000Z",
      lastAt: "2023-02-19T00:00:00.000Z",
    };
    const withCounts = (counts: readonly (readonly [number, number])[]) =>
      Provider.parse({
        ...provider.toJSON(),
        communityRecommendations: counts.map(([forCount, againstCount]) => ({
          ...recommendation,
          forCount,
          againstCount,
        })),
      });
    expect(communityBalance(withCounts([[4, 1]]))).toBe(3);
    expect(communityBalance(withCounts([[0, 2]]))).toBe(-2);
    expect(communityBalance(withCounts([[4, 1], [2, 0]]))).toBe(5);
    expect(communityBalance(withCounts([]))).toBe(0);
    expect(communityBalance(provider)).toBe(0);
    expect(providerDocument(withCounts([[7, 1]])).communityBalance).toBe(6);
  });

  it("retains registration codes without promoting them to operational proof", () =>
  {
    expect(Provider.parse(provider).operatingStatuses).toEqual([{
      system: "CNPJ_REGISTRATION",
      code: "02",
      origin,
    }]);
    expect(
      Provider.schema.safeParse({
        ...provider.toJSON(),
        operatingStatuses: [{ system: "CNPJ_REGISTRATION", code: "02", origin, isOperating: true }],
      }).success,
    ).toBe(false);
  });
  it("permits Providers without CNPJ and leaves unknown data absent", () =>
  {
    const partial = {
      providerId: provider.providerId,
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
      sources: [{ ...source, system: "STAFF", recordId: "observation-1" }],
    };
    expect(Provider.parse(partial)).toEqual(partial);
  });
  it("retains identity and last facts on source absence or logical deletion", () =>
  {
    const absent = {
      ...provider.toJSON(),
      sources: [{ ...source, presence: "ABSENT" }],
      deletedAt: "2026-10-11T12:00:00Z",
    };
    expect(Provider.parse(absent)).toEqual(absent);
  });
  it("preserves other attributable sources and confirmed service evidence", () =>
  {
    const staffOrigin = { system: "STAFF", recordId: "verification-1" };
    const enriched: Provider = Provider.parse({
      ...provider.toJSON(),
      sources: [...provider.sources, { ...source, ...staffOrigin }],
      services: [{
        serviceId: provider.providerId,
        status: "CONFIRMED",
        confirmedAt: source.observedAt,
        origin: staffOrigin,
      }],
      serviceAreas: [{ regionId: provider.providerId, status: "CONFIRMED", origin: staffOrigin }],
    });
    expect(Provider.parse(enriched)).toEqual(enriched);
  });
  it.each([
    { ...provider.toJSON(), providerId: "00123456000190" },
    { ...provider.toJSON(), providerId: "550e8400-e29b-41d4-a716-446655440000" },
    { ...provider.toJSON(), unknownField: provider.providerId },
    { ...provider.toJSON(), cnpj: origin.recordId },
    { ...provider.toJSON(), sources: [] },
    { ...provider.toJSON(), sources: [source, source] },
    { ...provider.toJSON(), identifiers: [...(provider.identifiers ?? []), ...(provider.identifiers ?? [])] },
    {
      ...provider.toJSON(),
      names: [{ value: "Other", kind: "TRADE", origin: { ...origin, recordId: "unknown" } }],
    },
    { ...provider.toJSON(), locations: [{ municipalityCode: "7563", origin }] },
    { ...provider.toJSON(), services: [{ serviceId: provider.providerId, status: "CONFIRMED", origin }] },
    { ...provider.toJSON(), updatedAt: "2020-01-01T00:00:00Z" },
  ])("rejects invalid identity, ownership and provenance %#", (value) =>
  {
    expect(Provider.schema.safeParse(value).success).toBe(false);
  });
  it("packages an explicit strict ES template with exact identifier tuple lookup", () =>
  {
    expect(providerIndexAlias).toBe("providers");
    expect(providerIndexName).toBe("providers-v1");
    expect(providerIndex("run-").alias).toBe("run-providers");
    expect(providerIndexVersion).toBe(1);
    expect(providerIndexTemplate.index_patterns).toEqual([providerIndexName]);
    expect(providerIndexTemplate.template.aliases).toHaveProperty(providerIndexAlias);
    expect(providerIndexTemplate.template.mappings.dynamic).toBe("strict");
    expect(providerIndexTemplate.template.mappings.properties.identifiers).toMatchObject({
      type: "nested",
      properties: { system: { type: "keyword" }, value: { type: "keyword" } },
    });
    expect(providerIndexTemplate.template.mappings.properties.phoneKeys).toEqual({ type: "keyword" });
    expect(providerIndexTemplate.template.mappings.properties.communityRecommendations).toMatchObject({
      type: "nested",
    });
    expect(providerIndexTemplate.template.mappings.properties.communityBalance).toEqual({ type: "long" });
    const schema = MappingSchema.parse(z.toJSONSchema(Provider.schema));
    expect(Object.keys(providerIndexTemplate.template.mappings.properties).sort()).toEqual(
      [...Object.keys(schema.properties), "phoneKeys", "verifiedWhatsApp", "communityBalance"].sort(),
    );
  });
});
