import { Provider } from "../../src/domain/entities/provider/provider.ts";
import type { ProviderSearchResult } from "../../src/domain/repositories/provider/provider-operations.ts";

/** Synthetic registry facts preserve the distinction between retail and actual repair evidence. */
export function providerSearchResultFixture(): ProviderSearchResult
{
  const origin = { system: "SYNTHETIC_REGISTRY", recordId: "synthetic-record" };
  return {
    status: "LIMITED",
    reason: "BYTE_LIMIT",
    location: { regionId: "019b1000-0000-7000-8000-000000000001", city: "Synthetic city" },
    hits: ["Retail", "Repair"].map((kind, index) => ({
      provider: Provider.parse({
        providerId: `019b1000-0000-7000-8000-00000000000${String(index + 2)}`,
        createdAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-10-02T00:00:00Z",
        sources: [{
          ...origin,
          observedAt: "2026-10-01T00:00:00Z",
          assessedAt: "2026-10-02T00:00:00Z",
          presence: "PRESENT",
          producerVersion: 1,
        }],
        names: [{ kind: "TRADE", value: `Synthetic cooling ${kind}`, origin }],
        classifications: Array.from({ length: 60 }, (_, classification) => ({
          system: "SYNTHETIC_ACTIVITY",
          // Each code has one description, as in a real registry.
          code: `${kind}-${String(classification)}`,
          description: kind === "Retail" ? "Comércio de equipamentos" : "Manutenção de ar condicionado",
          origin,
        })),
        contactCandidates: [{ kind: "PHONE", value: "+5500000000000", origin }],
      }),
      score: 1,
      matches: [{ field: "classifications", index: 0 }],
      uncertainties: ["CAPABILITY_UNCONFIRMED", "COVERAGE_UNCONFIRMED", "WHATSAPP_UNVERIFIED"],
    })),
  };
}

/**
 * A result at the production Provider search maximum: 20 hits from the catalog, Places and the web, within the 64 KiB
 * the search keeps, each hit with its registry activities, contacts, rating and web description.
 */
export function providerSearchMaximumResultFixture(salt = 0): ProviderSearchResult
{
  const origin = { system: "CNPJ", recordId: "12345678000190" };
  const activities = [
    [
      "4322-3/02",
      "Instalação e manutenção de sistemas centrais de ar condicionado, de ventilação e refrigeração",
    ],
    ["9521-5/00", "Reparação e manutenção de equipamentos eletroeletrônicos de uso pessoal e doméstico"],
    ["4321-5/00", "Instalação e manutenção elétrica"],
    ["4757-1/00", "Comércio varejista especializado de peças e acessórios para aparelhos eletroeletrônicos"],
    ["3314-7/07", "Manutenção e reparação de máquinas e aparelhos de refrigeração e ventilação industrial"],
    ["4330-4/99", "Outras obras de acabamento da construção"],
  ] as const;
  return {
    status: "COMPLETE",
    reason: null,
    location: {
      regionId: "019b1000-0000-7000-8000-000000000001",
      city: "Foz do Iguaçu",
      neighborhood: "Centro",
    },
    sources: [
      { source: "CATALOG", status: "COMPLETE" },
      { source: "GOOGLE_PLACES", status: "COMPLETE" },
      { source: "WEB_SEARCH", status: "COMPLETE" },
    ],
    hits: Array.from({ length: 20 }, (_, index) => ({
      provider: Provider.parse({
        providerId: `019b1000-0000-7000-8${String(salt)}00-${String(index).padStart(12, "0")}`,
        createdAt: "2026-10-01T00:00:00Z",
        updatedAt: "2026-10-02T00:00:00Z",
        sources: [{
          ...origin,
          observedAt: "2026-10-01T00:00:00Z",
          assessedAt: "2026-10-02T00:00:00Z",
          presence: "PRESENT",
          producerVersion: 1,
        }],
        names: [
          { kind: "LEGAL", value: `Refrigeração Iguaçu Comércio e Serviços ${String(index)} LTDA`, origin },
          { kind: "TRADE", value: `Refrigeração Iguaçu ${String(index)}`, origin },
        ],
        classifications: activities.map(([code, description]) => ({
          system: "CNAE",
          code,
          description,
          origin,
        })),
        contactCandidates: [
          { kind: "PHONE", value: `+55459999${String(index).padStart(5, "0")}`, origin },
          { kind: "PHONE", value: `+55453025${String(index).padStart(4, "0")}`, origin },
          { kind: "EMAIL", value: `contato${String(index)}@example.com.br`, origin },
        ],
        locations: [{
          city: "Foz do Iguaçu",
          neighborhood: "Vila Yolanda",
          street: "Rua Almirante Barroso",
          number: "1200",
          stateCode: "PR",
          countryCode: "BR",
          origin,
        }],
      }),
      score: 12.5 - index / 4,
      matches: [{ field: "classifications", index: 0 }, { field: "names", index: 1 }],
      evidence: [
        {
          source: "GOOGLE_PLACES",
          place: { id: `place-${String(index)}`, rating: 4.7, userRatingCount: 120 + index },
          location: "WITHIN_CITY",
        },
        {
          source: "WEB_SEARCH",
          sourceUrl: `https://example.com.br/${String(index)}`,
          serviceDescription:
            "Instalação, limpeza e manutenção de ar condicionado split e janela, com atendimento residencial e comercial.",
        },
      ],
      uncertainties: ["CAPABILITY_UNCONFIRMED", "COVERAGE_UNCONFIRMED", "WHATSAPP_UNVERIFIED"],
      contactHistory: { contacted: 3, replied: 2, medianFirstReplyMinutes: 14 },
    })),
  };
}
