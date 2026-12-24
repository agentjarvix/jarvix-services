import { randomUUID } from "node:crypto";
import { WebCandidateRefused } from "../../domain/exceptions/provider/web-candidate-refused.ts";
import type { IProviderHistoryRepository } from "../../domain/repositories/provider/i-provider-history-repository.ts";
import type { ProviderSearchLimits } from "../../domain/repositories/provider/provider-operations.ts";
import { type ChannelVerificationRecorder, ChannelVerificationRefused } from "./channel-verification.ts";
import type { ProviderSearch, ProviderSearchModelOutput } from "./provider-search.ts";
import {
  type ChannelVerificationRecorded,
  type IProviderTools,
  type PromoteWebCandidateToolInput,
  type ProviderPreferenceRecorded,
  type ProviderSearchToolInput,
  type ProviderToolCaller,
  ProviderToolRefusal,
  type RecordChannelVerificationToolInput,
  type SetProviderPreferenceToolInput,
  type WebCandidatePromoted,
} from "./provider-tools-contract.ts";
import type { WebProviderPromoter } from "./web-provider-promotion.ts";

export interface ProviderToolsConfiguration
{
  /** How many hits and how many bytes of result one search may return. */
  readonly searchLimits: ProviderSearchLimits;
  /** How long one search has to answer, in milliseconds. */
  readonly searchTimeoutMs: number;
}

/** The tools a run reads Providers with, for the application and tenant its call names. */
export class ProviderTools implements IProviderTools
{
  constructor(
    private readonly providerSearch: Pick<ProviderSearch, "search">,
    private readonly history: Pick<IProviderHistoryRepository, "setPreference">,
    private readonly promoter: Pick<WebProviderPromoter, "promote">,
    private readonly verification: Pick<ChannelVerificationRecorder, "record">,
    private readonly configuration: ProviderToolsConfiguration,
  )
  {}

  async search(caller: ProviderToolCaller, input: ProviderSearchToolInput): Promise<ProviderSearchModelOutput>
  {
    if (caller.personId === undefined)
    {
      throw new ProviderToolRefusal("A Provider search is made on behalf of a person: this call names none.");
    }
    return this.providerSearch.search({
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
        ...(input.neighboringCityRegionIds == null
          ? {}
          : { neighboringCityRegionIds: input.neighboringCityRegionIds }),
      },
      limits: this.configuration.searchLimits,
      audience: {
        scope: { applicationId: caller.applicationId, tenantId: caller.tenantId },
        requester: { kind: "PERSON", id: caller.personId },
        groupId: caller.groupId ?? null,
        caseReference: input.caseReference,
      },
      deadline: Date.now() + this.configuration.searchTimeoutMs,
    });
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
    // The Group is the one the call names, never one the model gives: a private chat has none to state a preference for.
    if (input.target === "GROUP" && caller.groupId === undefined)
    {
      throw new ProviderToolRefusal(
        "This conversation is not in a Group, so there is no Group to state a preference for: use PERSON.",
      );
    }
    const owner = input.target === "GROUP" && caller.groupId !== undefined
      ? { kind: "GROUP" as const, id: caller.groupId }
      : { kind: "PERSON" as const, id: caller.personId };
    await this.history.setPreference(
      { applicationId: caller.applicationId, tenantId: caller.tenantId },
      owner,
      input.providerId,
      input.preference,
    );
    return { recorded: input.preference, providerId: input.providerId };
  }

  async promoteWebCandidate(
    caller: ProviderToolCaller,
    input: PromoteWebCandidateToolInput,
  ): Promise<WebCandidatePromoted>
  {
    try
    {
      const provider = await this.promoter.promote(
        { applicationId: caller.applicationId, tenantId: caller.tenantId },
        {
          id: input.id,
          ...(input.category == null ? {} : { category: input.category }),
          ...(input.city == null ? {} : { city: input.city }),
        },
      );
      return { providerId: provider.providerId };
    }
    catch (error)
    {
      if (error instanceof WebCandidateRefused)
      {
        throw new ProviderToolRefusal(`The web candidate cannot be promoted: ${error.reason}.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  async recordChannelVerification(
    _caller: ProviderToolCaller,
    input: RecordChannelVerificationToolInput,
  ): Promise<ChannelVerificationRecorded>
  {
    try
    {
      return await this.verification.record(input.providerId, input.contactIndex, input.result);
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
}
