import { randomUUID } from "node:crypto";
import { Provider } from "../../domain/entities/provider/provider.ts";
import type { INeighborsOffers } from "../../domain/repositories/provider/i-neighbors-offers.ts";
import type {
  IProviderHistoryRepository,
  ProviderHistoryScope,
} from "../../domain/repositories/provider/i-provider-history-repository.ts";
import type { IProviderRepository } from "../../domain/repositories/provider/i-provider-repository.ts";
import type { ProviderSearchLimits } from "../../domain/repositories/provider/provider-operations.ts";
import { type ChannelVerificationRecorder, ChannelVerificationRefused } from "./channel-verification.ts";
import type { ProviderSearch, ProviderSearchModelOutput } from "./provider-search.ts";
import {
  type ChannelVerificationRecorded,
  type ContactReferenceResolution,
  type EraseGroupToolInput,
  type ErasePersonToolInput,
  type IProviderTools,
  type ProviderHistoryErased,
  type ProviderPreferenceRecorded,
  type ProviderSearchToolInput,
  type ProviderToolCaller,
  ProviderToolRefusal,
  type RecordChannelVerificationToolInput,
  type RecordWorkContactsToolInput,
  type ResolveContactReferenceToolInput,
  type SetProviderPreferenceToolInput,
  type WorkContactsRecorded,
} from "./provider-tools-contract.ts";

export interface ProviderToolsConfiguration
{
  /** How many hits and how many bytes of result one search may return. */
  readonly searchLimits: ProviderSearchLimits;
  /** How long one search has to answer, in milliseconds. */
  readonly searchTimeoutMs: number;
}

/** The tools a run reads Providers with, for the platform and agent its call names. */
export class ProviderTools implements IProviderTools
{
  constructor(
    private readonly providerSearch: Pick<ProviderSearch, "search">,
    private readonly history: Pick<
      IProviderHistoryRepository,
      "setPreference" | "record" | "erasePerson" | "eraseGroup" | "eraseAgent" | "eraseTenant"
    >,
    private readonly verification: Pick<ChannelVerificationRecorder, "record">,
    private readonly neighborsOffers: INeighborsOffers,
    private readonly configuration: ProviderToolsConfiguration,
    private readonly providers: Pick<IProviderRepository, "read">,
  )
  {}

  async search(caller: ProviderToolCaller, input: ProviderSearchToolInput): Promise<ProviderSearchModelOutput>
  {
    if (caller.personId === undefined)
    {
      throw new ProviderToolRefusal("A Provider search is made on behalf of a person: this call names none.");
    }
    const scope = { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId };
    const includeNeighboringCities = await this.mayIncludeNeighbors(caller, scope, input);
    const output = await this.providerSearch.search({
      operationId: randomUUID(),
      // A field the model does not give is null: it takes the search's default.
      criteria: {
        terms: input.terms,
        excludedTerms: input.excludedTerms ?? [],
        excludedNames: input.excludedNames ?? [],
        preferredNames: input.preferredNames ?? [],
        coverage: input.coverage ?? "POSSIBLE",
      },
      place: {
        cityRegionId: input.cityRegionId,
        ...(input.neighborhoodRegionId == null ? {} : { neighborhoodRegionId: input.neighborhoodRegionId }),
        ...(includeNeighboringCities ? { includeNeighboringCities: true } : {}),
      },
      limits: this.configuration.searchLimits,
      audience: {
        scope,
        requester: { kind: "PERSON", id: caller.personId },
        groupId: caller.groupId ?? null,
        ...(caller.personGroupIds === undefined ? {} : { requesterGroupIds: caller.personGroupIds }),
        ...(caller.work === undefined ? {} : { workReference: caller.work }),
      },
      deadline: Date.now() + this.configuration.searchTimeoutMs,
    });
    await this.keepNeighborsOffer(caller, scope, output.neighboringCitiesQuestionApplies);
    return output;
  }

  /**
   * The wider search is honored only when the work's last search offered the question and this call carries another
   * message than the one that offered it: the person wrote after the question. Any other call searches locally, without
   * saying so, as Jarvix does. The model decides whether what the person wrote was a yes.
   */
  private async mayIncludeNeighbors(
    caller: ProviderToolCaller,
    scope: ProviderHistoryScope,
    input: ProviderSearchToolInput,
  ): Promise<boolean>
  {
    if (input.includeNeighboringCities !== true) return false;
    if (caller.work === undefined || caller.messageId === undefined) return false;
    const offer = await this.neighborsOffers.read(scope, caller.work);
    return offer !== null && offer.messageId !== caller.messageId;
  }

  /** What the work's last search did: offered the question, with the message of this call, or did not. */
  private async keepNeighborsOffer(
    caller: ProviderToolCaller,
    scope: ProviderHistoryScope,
    offered: boolean,
  ): Promise<void>
  {
    if (caller.work === undefined) return;
    if (offered) await this.neighborsOffers.offer(scope, caller.work, caller.messageId ?? null);
    else await this.neighborsOffers.clear(scope, caller.work);
  }

  async setPreference(
    caller: ProviderToolCaller,
    input: SetProviderPreferenceToolInput,
  ): Promise<ProviderPreferenceRecorded>
  {
    if (caller.personId === undefined)
    {
      throw new ProviderToolRefusal("Only a person can state a Provider preference: this call names none.");
    }
    if (input.target === "PERSON" && input.groupId != null)
    {
      throw new ProviderToolRefusal(
        "Give groupId only with target GROUP: call again with GROUP or without groupId.",
      );
    }
    const owner = input.target === "GROUP"
      ? {
        kind: "GROUP" as const,
        id: groupOfPreference(caller.groupId, caller.personGroupIds ?? [], input.groupId ?? null),
      }
      : { kind: "PERSON" as const, id: caller.personId };
    await this.history.setPreference(
      { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId },
      owner,
      input.providerId,
      input.preference,
    );
    return { recorded: input.preference, providerId: input.providerId };
  }

  async recordChannelVerification(
    _caller: ProviderToolCaller,
    input: RecordChannelVerificationToolInput,
  ): Promise<ChannelVerificationRecorded>
  {
    try
    {
      return await this.verification.record(input.providerId, input.address, input.result);
    }
    catch (error)
    {
      if (error instanceof ChannelVerificationRefused)
      {
        throw new ProviderToolRefusal(`The verification cannot be recorded: ${error.reason}.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  /**
   * Resolves the reference of a hit into its Provider's name and phone, for the Runtime's code. It reads exactly the
   * Provider the reference names, never searches, and refuses a deleted one, a different id and a caller that is not
   * trusted: the phone never reaches the model (PROV-024).
   */
  async resolveContactReference(
    caller: ProviderToolCaller,
    input: ResolveContactReferenceToolInput,
  ): Promise<ContactReferenceResolution>
  {
    if (caller.trusted !== true) return { status: "REFUSED", code: "NOT_TRUSTED" };
    if (caller.personId === undefined) return { status: "REFUSED", code: "NO_PERSON" };
    const providerId = /^provider:(.+)$/u.exec(input.contactReference)?.[1];
    if (providerId === undefined || !Provider.schema.shape.providerId.safeParse(providerId).success)
    {
      return { status: "REFUSED", code: "INVALID_REFERENCE" };
    }
    const provider = await this.providers.read(providerId);
    if (provider?.providerId !== providerId) return { status: "REFUSED", code: "PROVIDER_UNAVAILABLE" };
    if (provider.deletedAt !== undefined) return { status: "REFUSED", code: "PROVIDER_DELETED" };
    const phones = (provider.contactCandidates ?? []).map((contact, index) => ({
      index,
      phone: contact.kind === "EMAIL" ? null : Provider.normalizePhone(contact.value, contact.countryCode),
      registered: contact.kind !== "EMAIL"
        && provider.hasVerifiedWhatsAppAddress(contact.value, contact.countryCode),
    }));
    const chosen = input.contactIndex === undefined
      ? phones.find((contact) => contact.phone !== null && contact.registered)
        ?? phones.find((contact) => contact.phone !== null)
      : phones[input.contactIndex];
    if (chosen?.phone == null) return { status: "REFUSED", code: "NO_CONTACT" };
    const names = provider.names ?? [];
    const name = (names.find((entry) => entry.kind === "TRADE") ?? names[0])?.value;
    return { status: "RESOLVED", name: name ?? null, phone: chosen.phone };
  }

  async erasePerson(caller: ProviderToolCaller, input: ErasePersonToolInput): Promise<ProviderHistoryErased>
  {
    await this.history.erasePerson(
      { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId },
      input.personId,
    );
    return { erased: true };
  }

  async eraseGroup(caller: ProviderToolCaller, input: EraseGroupToolInput): Promise<ProviderHistoryErased>
  {
    await this.history.eraseGroup(
      { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId },
      input.groupId,
    );
    return { erased: true };
  }

  async eraseAgent(caller: ProviderToolCaller): Promise<ProviderHistoryErased>
  {
    await this.history.eraseAgent({
      platformId: caller.platformId,
      tenantId: caller.tenantId,
      agentId: caller.agentId,
    });
    return { erased: true };
  }

  async eraseTenant(caller: ProviderToolCaller): Promise<ProviderHistoryErased>
  {
    await this.history.eraseTenant({
      platformId: caller.platformId,
      tenantId: caller.tenantId,
      agentId: caller.agentId,
    });
    return { erased: true };
  }

  /** Each Provider's row is an upsert that keeps what it holds, so a call with fewer facts erases nothing. */
  async recordWorkContacts(
    caller: ProviderToolCaller,
    input: RecordWorkContactsToolInput,
  ): Promise<WorkContactsRecorded>
  {
    const scope = { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId };
    const owner = input.forPerson === undefined
      ? { kind: "GROUP" as const, id: input.forGroup ?? "" }
      : { kind: "PERSON" as const, id: input.forPerson };
    for (const contact of input.contacts)
    {
      await this.history.record(scope, {
        caseReference: input.workReference,
        providerId: contact.providerId,
        owner,
        selected: contact.selected,
        ...(contact.result === null ? {} : { result: contact.result }),
        contact: {
          replied: contact.replied,
          ...(contact.firstReplyMinutes === null ? {} : { firstReplyMinutes: contact.firstReplyMinutes }),
        },
        ...(contact.contactOutcome === null ? {} : { contactOutcome: contact.contactOutcome }),
      });
    }
    return { workReference: input.workReference, contacts: input.contacts.length };
  }
}

/**
 * The Group a person states a preference for: the Group of the conversation they are in, or in private one of the
 * Groups the platform told they belong to. A Group the model names is never taken on its word.
 */
function groupOfPreference(
  conversationGroupId: string | undefined,
  personGroupIds: readonly string[],
  named: string | null,
): string
{
  if (conversationGroupId !== undefined)
  {
    if (named !== null && named !== conversationGroupId)
    {
      throw new ProviderToolRefusal(
        "A preference for another Group is stated in private: this conversation's Group is the only one it can be for.",
      );
    }
    return conversationGroupId;
  }
  if (named === null)
  {
    throw new ProviderToolRefusal(
      personGroupIds.length === 0
        ? "This person has no Group to state a preference for: use PERSON."
        : "Ask the person which Group, then call again with groupId.",
    );
  }
  if (!personGroupIds.includes(named))
  {
    throw new ProviderToolRefusal(
      "That is not one of this person's Groups: ask the person which Group they mean.",
    );
  }
  return named;
}
