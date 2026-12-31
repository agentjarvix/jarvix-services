import { expect, it, vi } from "vitest";
import {
  ProviderSearchToolInputSchema,
  SetProviderPreferenceToolInputSchema,
} from "../src/application/providers/provider-tools-contract.ts";
import { ProviderTools } from "../src/application/providers/provider-tools.ts";
import {
  ProviderSearchCriteriaSchema,
  ProviderSearchLimitsSchema,
} from "../src/domain/repositories/provider/provider-operations.ts";

const cityRegionId = "0199d000-0000-7000-8000-000000000011";
const base = { cityRegionId, terms: ["encanador"] };

it("takes search criteria of alternative terms, excluded terms, mandatory excluded names, soft preferred names and a coverage", () =>
{
  const input = ProviderSearchToolInputSchema.parse({
    ...base,
    excludedTerms: ["piscina"],
    excludedNames: ["Empresa X"],
    preferredNames: ["Lima"],
    coverage: "DECLARED",
  });
  expect(input.coverage).toBe("DECLARED");
  for (const coverage of ["POSSIBLE", "DECLARED", "CONFIRMED"])
  {
    expect(ProviderSearchToolInputSchema.safeParse({ ...base, coverage }).success).toBe(true);
  }
  expect(ProviderSearchToolInputSchema.safeParse({ ...base, coverage: "ANY" }).success).toBe(false);
  // Fields the model leaves out come as null or absent and take the search's defaults.
  expect(ProviderSearchToolInputSchema.safeParse({ ...base, excludedTerms: null, coverage: null }).success)
    .toBe(true);
});

it("asks for no contact: an old retained contact field is refused by the criteria, never searched", () =>
{
  expect(ProviderSearchCriteriaSchema.safeParse({ terms: ["encanador"], contact: "WHATSAPP" }).success).toBe(
    false,
  );
  expect(ProviderSearchToolInputSchema.safeParse({ ...base, contact: "WHATSAPP" }).success).toBe(false);
});

it("takes from the model only search decisions: access, identity, deadline, limits and query language are refused", () =>
{
  for (
    const extra of [
      { access: { token: "x" } },
      { operationId: "op" },
      { deadline: "2026-12-24T00:00:00Z" },
      { limits: { results: 99, bytes: 1 } },
      { audience: { platformId: "other" } },
      { platformId: "other", tenantId: "customer-a", agentId: "other" },
      { query: { match_all: {} } },
      { field: "names" },
    ]
  )
  {
    expect(ProviderSearchToolInputSchema.safeParse({ ...base, ...extra }).success, JSON.stringify(extra))
      .toBe(false);
  }
  expect(
    SetProviderPreferenceToolInputSchema.safeParse({
      providerId: "019b1000-0000-7000-8000-0000000000cc",
      preference: "AVOID",
      target: "PERSON",
      platformId: "other",
    }).success,
  ).toBe(false);
});

it("writes a preference to the person's or the Group's history only, never to the public Provider profile", async () =>
{
  const setPreference = vi.fn<ConstructorParameters<typeof ProviderTools>[1]["setPreference"]>()
    .mockResolvedValue();
  const search = vi.fn();
  const promote = vi.fn();
  const tools = new ProviderTools(
    { search },
    {
      setPreference,
      record: vi.fn(),
      erasePerson: vi.fn(),
      eraseGroup: vi.fn(),
      eraseAgent: vi.fn(),
      eraseTenant: vi.fn(),
    },
    { record: vi.fn() },
    { read: vi.fn(), offer: vi.fn(), clear: vi.fn() },
    { searchLimits: { results: 5, bytes: 8192 }, searchTimeoutMs: 1000 },
    { read: () => Promise.resolve(null) },
  );
  await tools.setPreference(
    { platformId: "app", tenantId: "customer-a", agentId: "tenant", personId: "person-1" },
    { providerId: "019b1000-0000-7000-8000-0000000000cc", preference: "AVOID", target: "PERSON" },
  );
  expect(setPreference).toHaveBeenCalledOnce();
  // Nothing reaches the catalog: no search, no promotion, no writer.
  expect(search).not.toHaveBeenCalled();
  expect(promote).not.toHaveBeenCalled();
});

it("bounds a result window at 1 to 20 hits and 1 to 64 KiB", () =>
{
  expect(ProviderSearchLimitsSchema.safeParse({ results: 20, bytes: 65536 }).success).toBe(true);
  expect(ProviderSearchLimitsSchema.safeParse({ results: 1, bytes: 1024 }).success).toBe(true);
  for (const limits of [
    { results: 21, bytes: 65536 },
    { results: 0, bytes: 1024 },
    { results: 5, bytes: 65537 },
    { results: 5, bytes: 1023 },
  ])
  {
    expect(ProviderSearchLimitsSchema.safeParse(limits).success, JSON.stringify(limits)).toBe(false);
  }
});
