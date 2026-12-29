import { expect, it } from "vitest";
import { Provider } from "../src/domain/entities/provider/provider.ts";
import {
  providerDocument,
  readProviderDocument,
} from "../src/infrastructure/elasticsearch/provider/provider-document.ts";
import fixture from "./fixtures/provider-search.json" with { type: "json" };

it("derives the latest Channel answer per normalized phone without combining addresses", () =>
{
  const base = Provider.parse(fixture.providers[0]);
  const source = base.sources[0];
  if (source === undefined) throw new Error("Missing source");
  const first = { system: "PROVIDER_QUALIFICATION", recordId: "first" };
  const second = { system: "PROVIDER_QUALIFICATION", recordId: "second" };
  const sources = [source, { ...source, ...first }, { ...source, ...second }];
  const answers = [
    {
      kind: "PHONE",
      value: "+5520980000001",
      origin: first,
      channelVerifications: [{
        channel: "WHATSAPP",
        result: "REGISTERED",
        verifiedAt: "2026-01-01T00:00:00Z",
      }],
    },
    {
      kind: "PHONE",
      value: "+5520980000001",
      origin: second,
      channelVerifications: [{
        channel: "WHATSAPP",
        result: "UNREGISTERED",
        verifiedAt: "2026-02-01T00:00:00Z",
      }],
    },
  ];
  const profile = (contacts: unknown) =>
    Provider.parse({ ...base.toJSON(), sources, contactCandidates: contacts });
  const unverified = profile(answers);
  expect(unverified.hasVerifiedWhatsAppAddress("+55 (20) 98000-0001")).toBe(false);
  expect(providerDocument(unverified).verifiedWhatsApp).toBe(false);
  expect(readProviderDocument(providerDocument(unverified))).toEqual(unverified);
  const other = { ...answers[0], value: "+5520980000002" };
  expect(providerDocument(profile([...answers, other])).verifiedWhatsApp).toBe(true);
  const last = {
    ...answers[0],
    channelVerifications: [{ channel: "WHATSAPP", result: "REGISTERED", verifiedAt: "2026-03-01T00:00:00Z" }],
  };
  const conflicting = {
    ...answers[1],
    channelVerifications: [{
      channel: "WHATSAPP",
      result: "UNREGISTERED",
      verifiedAt: "2026-01-01T00:00:00Z",
    }],
  };
  const ambiguous = profile([answers[0], conflicting]);
  expect(ambiguous.hasVerifiedWhatsAppAddress("+5520980000001")).toBe(false);
  expect(
    profile([answers[0], { ...conflicting, value: "+55 (20) 98000-0001" }])
      .hasVerifiedWhatsAppAddress("+5520980000001"),
  ).toBe(false);
  expect(providerDocument(ambiguous).verifiedWhatsApp).toBe(false);
  expect(readProviderDocument(providerDocument(ambiguous))).toEqual(ambiguous);
  expect(providerDocument(profile([conflicting, answers[0]])).verifiedWhatsApp).toBe(false);
  expect(providerDocument(profile([answers[0], conflicting, other])).verifiedWhatsApp).toBe(true);
  expect(providerDocument(profile([answers[0], conflicting, last])).verifiedWhatsApp).toBe(true);
  expect(profile([answers[0], conflicting, answers[1]]).hasVerifiedWhatsAppAddress("+5520980000001")).toBe(
    false,
  );
  const verified = profile([...answers, last]);
  expect(verified.hasVerifiedWhatsAppAddress("+5520980000001")).toBe(true);
  expect(verified.hasVerifiedWhatsAppAddress("+5520980000002")).toBe(false);
  expect(providerDocument(verified).verifiedWhatsApp).toBe(true);
  expect(() => readProviderDocument({ ...providerDocument(verified), verifiedWhatsApp: false })).toThrow();
  expect(
    providerDocument(profile([{ kind: "PHONE", value: "+5520980000001", origin: first }])).verifiedWhatsApp,
  ).toBe(false);
});
