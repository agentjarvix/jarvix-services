import { describe, expect, it } from "vitest";
import { type ProviderSourceContribution } from "../src/domain/entities/provider/provider-facts.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import { ProviderSourceRefusal } from "../src/domain/exceptions/provider/provider-source-refusal.ts";

const recordedAt = "2026-10-01T00:00:00Z";
const firstId = "019b0000-0000-7000-8000-000000000101";
const identifier = { system: "OVERTURE_GERS", value: "place-1" };

function contribution(
  phones: readonly string[],
  recordId = identifier.value,
  system = "OVERTURE",
): ProviderSourceContribution
{
  const origin = { system, recordId };
  return {
    sources: [{
      ...origin,
      presence: "PRESENT",
      observedAt: recordedAt,
      assessedAt: recordedAt,
      producerVersion: 1,
      sourceRelease: "2026-10",
      contentHash: `facts-${recordId}`,
    }],
    names: [{ value: recordId, kind: "TRADE", origin }],
    contactCandidates: phones.map((value) => ({ kind: "PHONE", value, origin })),
  };
}

function provider(phones: readonly string[], providerId = firstId): Provider
{
  return Provider.fromSource(contribution(phones), identifier, providerId, recordedAt);
}

describe("Provider phone identity", () =>
{
  it.each([
    ["+55 (11) 8765-4321", "+5511987654321"],
    ["+5511987654321", "+5511987654321"],
    ["+552187654321", "+5521987654321"],
    ["+551134567890", "+551134567890"],
    ["+551178765432", "+551178765432"],
    ["+14158765432", "+14158765432"],
    ["+351918765432", "+351918765432"],
    ["1187654321", null],
    ["87654321", null],
    ["+5511934567890", "+5511934567890"],
    ["+5511978765432", "+5511978765432"],
    ["+550087654321", null],
    ["+551187654321 ext 3", null],
    ["+551187654321/+552187654321", null],
  ])("normalizes %s without guessing ambiguous or nonmobile aliases", (value, expected) =>
  {
    expect(Provider.normalizePhone(value)).toBe(expected);
    if (expected !== null) expect(Provider.normalizePhone(expected)).toBe(expected);
  });

  it("uses national dialing plans without changing explicit foreign numbers", () =>
  {
    expect(Provider.normalizePhone("11 8765-4321", "BR")).toBe("+5511987654321");
    expect(Provider.normalizePhone("+14158765432", "BR")).toBe("+14158765432");
    expect(Provider.normalizePhone("11 3456-7890", "BR")).toBe("+551134567890");
    expect(Provider.normalizePhone("020 7946 0958", "GB")).toBe("+442079460958");
    expect(Provider.normalizePhone("(415) 555-2671", "US")).toBe("+14155552671");
    expect(Provider.normalizePhone("01 23 45 67 89", "FR")).toBe("+33123456789");
    expect(Provider.normalizePhone("021 123 4567", "ZZ")).toBeNull();
    expect(Provider.normalizePhone("020 7946 0958")).toBeNull();
  });

  it("derives a comparison key from a national contact without changing its original value", () =>
  {
    const origin = { system: "OVERTURE", recordId: identifier.value };
    const sourcePhone = "020 7946 0958";
    const value = Provider.fromSource(
      {
        ...contribution([]),
        contactCandidates: [{ kind: "PHONE", value: sourcePhone, countryCode: "GB", origin }],
      },
      identifier,
      firstId,
      recordedAt,
    );
    expect(value.phoneKeys).toEqual(["+442079460958"]);
    expect(value.contactCandidates?.[0]?.value).toBe(sourcePhone);
  });

  it("keeps source values and attribution while deriving unique identity keys", () =>
  {
    const value = provider(["+55 (11) 8765-4321", "+5511987654321", "+551134567890"]);
    expect(value.phoneKeys).toEqual(["+551134567890", "+5511987654321"]);
    expect(value.contactCandidates?.[0]?.value).toBe("+55 (11) 8765-4321");
    expect(value.toJSON()).not.toHaveProperty("phoneKeys");
    expect(value.contactCandidates?.[0]).not.toHaveProperty("verifiedAt");
  });

  it("uses published WhatsApp numbers as phone keys but never treats an email as a phone", () =>
  {
    const origin = { system: "OVERTURE", recordId: identifier.value };
    const value = Provider.fromSource(
      {
        ...contribution([]),
        contactCandidates: [
          { kind: "WHATSAPP", value: "+551187654321", origin },
          { kind: "EMAIL", value: "+552187654321", origin },
        ],
      },
      identifier,
      firstId,
      recordedAt,
    );
    expect(value.phoneKeys).toEqual(["+5511987654321"]);
    expect(value.contactCandidates?.every((contact) => contact.channelVerifications === undefined)).toBe(
      true,
    );
  });

  it("rejects new phoneless Providers and the retired review model", () =>
  {
    for (const phones of [[], ["ambiguous"]])
    {
      expect(() =>
        Provider.fromSource(
          contribution(phones),
          { system: " OVERTURE_GERS ", value: " place-1 " },
          firstId,
          recordedAt,
        )
      )
        .toThrow(expect.objectContaining({ reason: "NO_USABLE_PHONE", identifier }));
      expect(() => provider(phones)).toThrow(ProviderSourceRefusal);
    }
    const value = provider(["+551187654321"]).toJSON();
    expect(Provider.schema.safeParse({ ...value, associationStatus: "PENDING" }).success).toBe(false);
    expect(Provider.schema.safeParse({ ...value, associationReview: {} }).success).toBe(false);
  });

  it("merges same-phone sources without a CNPJ/name/address heuristic and replays unchanged", () =>
  {
    const first = provider(["+551187654321"]);
    const incoming = contribution(["+5511987654321"], "different-cnpj", "RECEITA_FEDERAL");
    const secondIdentifier = { system: "CNPJ", value: "different-cnpj" };
    const merged = first.withSource(incoming, secondIdentifier, recordedAt);
    expect(merged.providerId).toBe(firstId);
    expect(merged.sources).toHaveLength(2);
    expect(merged.names).toHaveLength(2);
    expect(merged.identifiers).toEqual([identifier, secondIdentifier]);
    expect(merged.phoneKeys).toEqual(["+5511987654321"]);
    expect(merged.withSource(incoming, secondIdentifier, recordedAt)).toBe(merged);
    const cleared = merged.withSource(contribution([]), identifier, recordedAt);
    expect(cleared.providerId).toBe(firstId);
    expect(cleared.contactCandidates).toEqual(incoming.contactCandidates);
    const absent = contribution([], "different-cnpj", "RECEITA_FEDERAL");
    const absentSource = absent.sources[0];
    if (absentSource === undefined) throw new Error("Missing fixture source");
    const absentContribution = { ...absent, sources: [{ ...absentSource, presence: "ABSENT" as const }] };
    expect(cleared.withSource(absentContribution, secondIdentifier, recordedAt).contactCandidates)
      .toEqual(incoming.contactCandidates);
  });
});

describe("telephones written in a text", () =>
{
  it("reads each number once, in any spelling, with the given country for one without its own", () =>
  {
    expect(Provider.telephonesIn("Nayra: (45) 99876-1234 ou +55 45 99876-1234", "BR")).toEqual([
      "+5545998761234",
    ]);
    expect(Provider.telephonesIn("45 99876-1234 e 41 98888-7777", "BR")).toEqual([
      "+5545998761234",
      "+5541988887777",
    ]);
    expect(Provider.telephonesIn("sem número aqui, só 2026", "BR")).toEqual([]);
    // Without a country, only a number written in international form is kept.
    expect(Provider.telephonesIn("Ligue 45 99876-1234 ou +55 41 98888-7777")).toEqual(["+5541988887777"]);
  });
});
