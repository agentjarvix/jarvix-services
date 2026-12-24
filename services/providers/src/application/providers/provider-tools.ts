import { randomUUID } from "node:crypto";
import type { IProviderHistoryRepository } from "../../domain/repositories/provider/i-provider-history-repository.ts";
import type { ProviderSearchLimits } from "../../domain/repositories/provider/provider-operations.ts";
import type { ProviderSearch, ProviderSearchModelOutput } from "./provider-search.ts";
import {
  type IProviderTools,
  type ProviderPreferenceRecorded,
  type ProviderSearchToolInput,
  type ProviderToolCaller,
  ProviderToolRefusal,
  type SetProviderPreferenceToolInput,
} from "./provider-tools-contract.ts";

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
    if ((input.target === "GROUP") !== (input.groupId != null))
    {
      throw new ProviderToolRefusal(
        "Give groupId with target GROUP and only then: call again with the Group's id or PERSON.",
      );
    }
    const owner = input.target === "GROUP" && input.groupId != null
      ? { kind: "GROUP" as const, id: input.groupId }
      : { kind: "PERSON" as const, id: caller.personId };
    await this.history.setPreference(
      { applicationId: caller.applicationId, tenantId: caller.tenantId },
      owner,
      input.providerId,
      input.preference,
    );
    return { recorded: input.preference, providerId: input.providerId };
  }
}
