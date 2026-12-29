import { expect, it, vi } from "vitest";
import {
  ChannelVerificationRecorder,
  providerContactAddress,
} from "../src/application/providers/channel-verification.ts";
import type {
  ProviderSourceRequest,
  ProviderSourceWriter,
} from "../src/application/providers/provider-write-contract.ts";
import { Provider } from "../src/domain/entities/provider/provider.ts";

const providerId = "019b5000-0000-7000-8000-000000000003";
const otherProviderId = "019b5000-0000-7000-8000-000000000004";
const address = "+5520900000901";
const placesOrigin = { system: "GOOGLE_PLACES", recordId: "place-1" };
const qualificationOrigin = { system: "PROVIDER_QUALIFICATION", recordId: address };
const listed = "+5520900000901";
const unlisted = "+5520900000902";
const now = new Date("2026-11-03T00:00:00Z");

function source(origin: typeof placesOrigin, observedAt: string)
{
  return { ...origin, observedAt, assessedAt: observedAt, producerVersion: 1, presence: "PRESENT" as const };
}

function provider(answers: readonly ("REGISTERED" | "UNREGISTERED")[] = [], id = providerId): Provider
{
  const listed = Provider.fromSource(
    {
      sources: [source(placesOrigin, "2026-11-01T00:00:00Z")],
      names: [{ value: "Encanador Fixture", kind: "TRADE", origin: placesOrigin }],
      contactCandidates: [
        { kind: "PHONE", value: "(20) 90000-0901", countryCode: "BR", origin: placesOrigin },
        { kind: "EMAIL", value: "someone@example.com", origin: placesOrigin },
      ],
    },
    { system: placesOrigin.system, value: placesOrigin.recordId },
    id,
    "2026-11-01T00:00:00Z",
  );
  if (answers.length === 0) return listed;
  return listed.withSource(
    {
      sources: [source(qualificationOrigin, "2026-11-02T00:00:00Z")],
      contactCandidates: [{
        kind: "PHONE",
        value: address,
        origin: qualificationOrigin,
        channelVerifications: answers.map((result) => ({
          channel: "WHATSAPP" as const,
          result,
          verifiedAt: "2026-11-02T00:00:00Z",
        })),
      }],
    },
    { system: qualificationOrigin.system, value: address },
    "2026-11-02T00:00:00Z",
  );
}

function fixture(stored: Provider | null, writtenId = providerId)
{
  const write = vi.fn<ProviderSourceWriter["write"]>((requests: readonly ProviderSourceRequest[]) =>
  {
    const request = requests[0];
    if (request === undefined) throw new Error("Missing request");
    const written = provider([], writtenId).withSource(
      request.contribution,
      request.identifier,
      now.toISOString(),
    );
    return Promise.resolve([{ provider: written }]);
  });
  const recorder = new ChannelVerificationRecorder(
    { read: () => Promise.resolve(stored) },
    { write },
    () => now,
  );
  return { recorder, write };
}

it("records a registered or unregistered answer on the Provider for everyone, without a message", async () =>
{
  for (const result of ["REGISTERED", "UNREGISTERED"] as const)
  {
    const { recorder, write } = fixture(provider());
    await expect(recorder.record(providerId, listed, result)).resolves.toEqual({
      providerId,
      address: listed,
      result,
      recorded: true,
    });
    const [requests] = write.mock.calls[0] ?? [];
    expect(requests?.[0]?.contribution.contactCandidates).toEqual([{
      kind: "PHONE",
      value: address,
      origin: qualificationOrigin,
      channelVerifications: [{ channel: "WHATSAPP", result, verifiedAt: "2026-11-03T00:00:00.000Z" }],
    }]);
  }
});

it("records nothing when the Channel cannot answer", async () =>
{
  const { recorder, write } = fixture(provider());
  await expect(recorder.record(providerId, listed, "INDETERMINATE")).resolves.toMatchObject({
    recorded: false,
  });
  expect(write).not.toHaveBeenCalled();
});

it("writes an answer again only when it is not the one on record, and the latest answer counts", async () =>
{
  const same = fixture(provider(["REGISTERED"]));
  await expect(same.recorder.record(providerId, listed, "REGISTERED")).resolves.toMatchObject({
    recorded: false,
  });
  expect(same.write).not.toHaveBeenCalled();
  const changed = fixture(provider(["REGISTERED"]));
  await expect(changed.recorder.record(providerId, listed, "UNREGISTERED")).resolves.toMatchObject({
    recorded: true,
  });
  // Contradictory answers at the same instant are none on record, so the answer is written.
  const conflicting = fixture(provider(["REGISTERED", "UNREGISTERED"]));
  await expect(conflicting.recorder.record(providerId, listed, "REGISTERED")).resolves.toMatchObject({
    recorded: true,
  });
});

it("refuses a Provider the catalog does not hold, and an address the Provider does not list, writing nothing", async () =>
{
  await expect(fixture(null).recorder.record(providerId, listed, "REGISTERED")).rejects.toMatchObject({
    reason: "UNKNOWN_PROVIDER",
  });
  for (const address of [unlisted, "+5520999990000", "someone@example.com"])
  {
    const { recorder, write } = fixture(provider());
    await expect(recorder.record(providerId, address, "REGISTERED")).rejects.toMatchObject({
      reason: "NO_SUCH_TELEPHONE",
    });
    expect(write).not.toHaveBeenCalled();
  }
});

it("fails when the record lands on another Provider", async () =>
{
  const { recorder } = fixture(provider(), otherProviderId);
  await expect(recorder.record(providerId, listed, "REGISTERED")).rejects.toThrow("another Provider");
});

it("finds the address a Provider lists whatever way the Provider wrote it", () =>
{
  expect(providerContactAddress(provider(), listed)).toBe(listed);
  expect(providerContactAddress(provider(), unlisted)).toBeNull();
});
