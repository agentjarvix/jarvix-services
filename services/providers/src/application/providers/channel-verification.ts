import { Provider } from "../../domain/entities/provider/provider.ts";
import type { IProviderRepository } from "../../domain/repositories/provider/i-provider-repository.ts";
import type { ProviderSourceWriter } from "./provider-write-contract.ts";
import { type ProviderSourceRequest, ProviderSourceRequestSchema } from "./provider-write-contract.ts";

const qualificationSystem = "PROVIDER_QUALIFICATION";

/** What the Channel answered for a telephone: INDETERMINATE is an answer that cannot be recorded. */
export type ChannelAnswer = "REGISTERED" | "UNREGISTERED" | "INDETERMINATE";

/** What recording an answer did: `recorded` is false when it changed nothing. */
export interface ChannelVerificationOutcome
{
  readonly providerId: string;
  readonly address: string;
  readonly result: ChannelAnswer;
  readonly recorded: boolean;
}

/** The Provider has no such Provider, or lists no such telephone. */
export class ChannelVerificationRefused extends Error
{
  constructor(readonly reason: "UNKNOWN_PROVIDER" | "NO_SUCH_TELEPHONE")
  {
    super(reason);
    this.name = "ChannelVerificationRefused";
  }
}

/** The WhatsApp address a Provider lists for a telephone, or null when it lists no such telephone. */
export function providerContactAddress(provider: Provider, address: string): string | null
{
  const requested = Provider.normalizePhone(address);
  if (requested === null) return null;
  const listed = (provider.contactCandidates ?? []).some((candidate) =>
    candidate.kind !== "EMAIL"
    && Provider.normalizePhone(candidate.value, candidate.countryCode) === requested
  );
  return listed ? requested : null;
}

/** The recorded answer when the latest answers for this address agree; conflicting answers are none. */
export function recordedWhatsAppAnswer(
  provider: Provider,
  address: string,
): "REGISTERED" | "UNREGISTERED" | null
{
  const answers = (provider.contactCandidates ?? []).flatMap((contact) =>
    contact.kind !== "EMAIL" && Provider.normalizePhone(contact.value, contact.countryCode) === address
      ? contact.channelVerifications ?? []
      : []
  );
  if (answers.length === 0) return null;
  const latest = Math.max(...answers.map((answer) => Date.parse(answer.verifiedAt)));
  const results = new Set(
    answers.filter((answer) => Date.parse(answer.verifiedAt) === latest).map((answer) => answer.result),
  );
  const [only] = [...results];
  return results.size === 1 && only !== undefined ? only : null;
}

function qualificationRequest(
  address: string,
  result: "REGISTERED" | "UNREGISTERED",
  verifiedAt: string,
): ProviderSourceRequest
{
  const origin = { system: qualificationSystem, recordId: address };
  return ProviderSourceRequestSchema.parse({
    requestId: `channel-verification:${address}:${verifiedAt}`,
    identifier: { system: qualificationSystem, value: address },
    contribution: {
      identifiers: [{ system: qualificationSystem, value: address }],
      sources: [{
        ...origin,
        observedAt: verifiedAt,
        assessedAt: verifiedAt,
        producerVersion: 1,
        presence: "PRESENT",
      }],
      contactCandidates: [{
        kind: "PHONE",
        value: address,
        origin,
        channelVerifications: [{ channel: "WHATSAPP", result, verifiedAt }],
      }],
    },
  });
}

/**
 * Records on a Provider what the Channel answered for one of its telephones, for everyone. The Channel is asked by
 * the caller, never by this service. A registered or unregistered answer is recorded unless it is already the answer
 * on record; an indeterminate one records nothing.
 */
export class ChannelVerificationRecorder
{
  constructor(
    private readonly catalog: Pick<IProviderRepository, "read">,
    private readonly writer: ProviderSourceWriter,
    private readonly now: () => Date = () => new Date(),
  )
  {}

  async record(
    providerId: string,
    telephone: string,
    result: ChannelAnswer,
  ): Promise<ChannelVerificationOutcome>
  {
    const provider = await this.catalog.read(providerId);
    if (provider === null || provider.deletedAt !== undefined)
    {
      throw new ChannelVerificationRefused("UNKNOWN_PROVIDER");
    }
    const address = providerContactAddress(provider, telephone);
    if (address === null) throw new ChannelVerificationRefused("NO_SUCH_TELEPHONE");
    if (result === "INDETERMINATE" || recordedWhatsAppAnswer(provider, address) === result)
    {
      return { providerId, address, result, recorded: false };
    }
    const [entry] = await this.writer.write([
      qualificationRequest(address, result, this.now().toISOString()),
    ]);
    if (entry === undefined || !("provider" in entry))
    {
      throw new Error("Channel verification could not be recorded on the Provider");
    }
    if (entry.provider.providerId !== providerId)
    {
      throw new Error("Channel verification was recorded on another Provider");
    }
    return { providerId, address, result, recorded: true };
  }
}
