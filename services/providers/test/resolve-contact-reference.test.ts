import { expect, it, vi } from "vitest";
import type { ProviderToolCaller } from "../src/application/providers/provider-tools-contract.ts";
import { ProviderTools } from "../src/application/providers/provider-tools.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import type { IProviderRepository } from "../src/domain/repositories/provider/i-provider-repository.ts";

const providerId = "019b1000-0000-7000-8000-0000000000a1";
const otherId = "019b1000-0000-7000-8000-0000000000a2";
const origin = { system: "SYNTHETIC_REGISTRY", recordId: "synthetic-record" };
const trusted: ProviderToolCaller = {
  platformId: "app",
  tenantId: "customer-a",
  agentId: "tenant",
  personId: "person-1",
  trusted: true,
};

function provider(id: string, fields: Record<string, unknown> = {}): Provider
{
  return Provider.parse({
    providerId: id,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-02T00:00:00Z",
    sources: [{
      ...origin,
      observedAt: "2026-10-01T00:00:00Z",
      assessedAt: "2026-10-02T00:00:00Z",
      presence: "PRESENT",
      producerVersion: 1,
    }, {
      system: "PROVIDER_QUALIFICATION",
      recordId: "q",
      observedAt: "2026-10-01T00:00:00Z",
      assessedAt: "2026-10-02T00:00:00Z",
      presence: "PRESENT",
      producerVersion: 1,
    }],
    names: [
      { kind: "LEGAL", value: "Synthetic Ltda", origin },
      { kind: "TRADE", value: "Synthetic Trade", origin },
    ],
    contactCandidates: [
      { kind: "EMAIL", value: "a@example.test", origin },
      { kind: "PHONE", value: "+5520999990001", origin },
      {
        kind: "WHATSAPP",
        value: "+5520999990002",
        origin: { system: "PROVIDER_QUALIFICATION", recordId: "q" },
        channelVerifications: [{
          channel: "WHATSAPP",
          result: "REGISTERED",
          verifiedAt: "2026-10-02T00:00:00Z",
        }],
      },
    ],
    ...fields,
  });
}

function tools(read: IProviderRepository["read"])
{
  return new ProviderTools(
    { search: vi.fn() },
    {
      setPreference: vi.fn(),
      record: vi.fn(),
      erasePerson: vi.fn(),
      eraseGroup: vi.fn(),
      eraseAgent: vi.fn(),
      eraseTenant: vi.fn(),
    },
    { record: vi.fn() },
    { read: vi.fn(), offer: vi.fn(), clear: vi.fn() },
    { searchLimits: { results: 5, bytes: 8192 }, searchTimeoutMs: 1000 },
    { read },
  );
}

it("resolves a valid reference to the trade name and the first registered phone, or the contact the model chose", async () =>
{
  const read = vi.fn<IProviderRepository["read"]>().mockResolvedValue(provider(providerId));
  const instance = tools(read);
  const contactReference = `provider:${providerId}`;
  expect(await instance.resolveContactReference(trusted, { contactReference })).toEqual({
    status: "RESOLVED",
    name: "Synthetic Trade",
    phone: "+5520999990002",
  });
  expect(await instance.resolveContactReference(trusted, { contactReference, contactIndex: 1 })).toEqual({
    status: "RESOLVED",
    name: "Synthetic Trade",
    phone: "+5520999990001",
  });
  expect(read).toHaveBeenCalledWith(providerId);
});

it("refuses a deleted Provider, an id the read does not match, an unknown Provider and a reference it cannot read", async () =>
{
  const deleted = tools(() => Promise.resolve(provider(providerId, { deletedAt: "2026-10-24T00:00:00Z" })));
  expect(await deleted.resolveContactReference(trusted, { contactReference: `provider:${providerId}` }))
    .toEqual({
      status: "REFUSED",
      code: "PROVIDER_DELETED",
    });
  const different = tools(() => Promise.resolve(provider(otherId)));
  expect(await different.resolveContactReference(trusted, { contactReference: `provider:${providerId}` }))
    .toEqual({
      status: "REFUSED",
      code: "PROVIDER_UNAVAILABLE",
    });
  const unknown = tools(() => Promise.resolve(null));
  expect(await unknown.resolveContactReference(trusted, { contactReference: `provider:${providerId}` }))
    .toEqual({
      status: "REFUSED",
      code: "PROVIDER_UNAVAILABLE",
    });
  const read = vi.fn<IProviderRepository["read"]>();
  const invalid = tools(read);
  for (const contactReference of ["S482913", "provider:", "provider:not-an-id", providerId])
  {
    expect(await invalid.resolveContactReference(trusted, { contactReference })).toEqual({
      status: "REFUSED",
      code: "INVALID_REFERENCE",
    });
  }
  expect(read).not.toHaveBeenCalled();
});

it("refuses a caller that is not trusted or names no person, before reading anything", async () =>
{
  const read = vi.fn<IProviderRepository["read"]>().mockResolvedValue(provider(providerId));
  const instance = tools(read);
  const contactReference = `provider:${providerId}`;
  expect(await instance.resolveContactReference({ ...trusted, trusted: false }, { contactReference }))
    .toEqual({
      status: "REFUSED",
      code: "NOT_TRUSTED",
    });
  const { trusted: _trusted, ...untagged } = trusted;
  expect(await instance.resolveContactReference(untagged, { contactReference })).toEqual({
    status: "REFUSED",
    code: "NOT_TRUSTED",
  });
  const { personId: _person, ...anonymous } = trusted;
  expect(await instance.resolveContactReference(anonymous, { contactReference })).toEqual({
    status: "REFUSED",
    code: "NO_PERSON",
  });
  expect(read).not.toHaveBeenCalled();
});

it("refuses a Provider with no phone, a contact index out of range and an email", async () =>
{
  const noPhone = tools(() =>
    Promise.resolve(
      provider(providerId, { contactCandidates: [{ kind: "EMAIL", value: "a@example.test", origin }] }),
    )
  );
  const contactReference = `provider:${providerId}`;
  expect(await noPhone.resolveContactReference(trusted, { contactReference })).toEqual({
    status: "REFUSED",
    code: "NO_CONTACT",
  });
  const instance = tools(() => Promise.resolve(provider(providerId)));
  for (const contactIndex of [0, 9])
  {
    expect(await instance.resolveContactReference(trusted, { contactReference, contactIndex })).toEqual({
      status: "REFUSED",
      code: "NO_CONTACT",
    });
  }
});
