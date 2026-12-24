import { describe, expect, it } from "vitest";
import { ProviderSourceContributionSchema } from "../src/domain/entities/provider/provider-facts.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import {
  ProviderSourceRequestSchema,
  ProviderSourceResultSchema,
} from "../src/infrastructure/provider-write/provider-write-contract.ts";

const identity = "019b0000-0000-7000-8000-000000000001";

const timestamp = "2026-10-25T00:00:00Z";

const origin = { system: "RECEITA_FEDERAL", recordId: "00001234000155" };

const identifier = { system: "CNPJ", value: origin.recordId };

const contribution = {
  identifiers: [identifier],
  sources: [{
    ...origin,
    assessedAt: timestamp,
    observedAt: timestamp,
    producerVersion: 1,
    presence: "PRESENT",
  }],
  names: [{ value: "Pool maintenance", kind: "TRADE", origin }],
};

const allocation = { providerId: identity, createdAt: timestamp };

describe("canonical frozen Provider write contracts", () =>
{
  it("validates source facts without admitting Provider-owned identity or lifecycle fields", () =>
  {
    expect(ProviderSourceContributionSchema.parse(contribution)).toEqual(contribution);
    expect(ProviderSourceContributionSchema.safeParse({ ...contribution, providerId: identity }).success)
      .toBe(false);
    expect(ProviderSourceContributionSchema.safeParse({ ...contribution, updatedAt: timestamp }).success)
      .toBe(false);
    expect(ProviderSourceContributionSchema.safeParse({ ...contribution, sources: [] }).success).toBe(false);
  });

  it("shares source attribution and uniqueness invariants with the complete Provider schema", () =>
  {
    const invalid = [
      { ...contribution, sources: [...contribution.sources, ...contribution.sources] },
      { ...contribution, identifiers: [identifier, identifier] },
      {
        ...contribution,
        names: [{ value: "Unattributed", kind: "TRADE", origin: { ...origin, recordId: "other" } }],
      },
    ];
    for (const value of invalid)
    {
      expect(ProviderSourceContributionSchema.safeParse(value).success).toBe(false);
      expect(Provider.schema.safeParse({ ...allocation, updatedAt: timestamp, ...value }).success).toBe(
        false,
      );
    }
  });

  it("retains exact request values through JSON", () =>
  {
    const request = { requestId: "original request:1", identifier, contribution };
    expect(ProviderSourceRequestSchema.parse(JSON.parse(JSON.stringify(request)))).toEqual(request);
    expect(ProviderSourceRequestSchema.safeParse({ ...request, requestId: " " }).success).toBe(false);
  });

  it("retains a typed refusal and its source identity across JSON", () =>
  {
    const refusal = {
      identifier,
      reason: "PHONE_IDENTITY_CONFLICT",
    };
    expect(ProviderSourceResultSchema.parse(JSON.parse(JSON.stringify({ refusal })))).toEqual({ refusal });
    expect(ProviderSourceResultSchema.safeParse({ refusal: { ...refusal, reason: "UNKNOWN" } }).success).toBe(
      false,
    );
    expect(
      ProviderSourceResultSchema.safeParse({}).success,
    ).toBe(false);
  });
});
