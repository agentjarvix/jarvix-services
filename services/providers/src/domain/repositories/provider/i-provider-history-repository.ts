import type {
  ProviderAnonymousCaseHistory,
  ProviderCaseHistoryContribution,
  ProviderCaseResult,
  ProviderContactHistory,
  ProviderSearchPreferences,
} from "./provider-operations.ts";

/** Whom every call acts for: the platform that asked, the customer and the agent it names, by the platform's own ids. An agent's id is unique only within its customer. */
export interface ProviderTenantScope
{
  readonly platformId: string;
  readonly tenantId: string;
}

export interface ProviderHistoryScope extends ProviderTenantScope
{
  readonly agentId: string;
}

/** A call that is for one agent, or, with no agent, for the customer as a whole. */
export interface ProviderCallScope extends ProviderTenantScope
{
  readonly agentId?: string;
}

/** The owner of a Case: one person or one group, by the platform's own id. */
export interface ProviderCaseOwner
{
  readonly kind: "PERSON" | "GROUP";
  readonly id: string;
}

/** What a contact's reply said of the contact itself. */
export type ProviderContactOutcome = "CLOSED" | "WRONG_NUMBER" | "REFUSED";

/** The latest state of one Case and one Provider; a field left out keeps what the row already holds. */
export interface ProviderHistoryEntry
{
  readonly caseReference: string;
  readonly providerId: string;
  readonly owner: ProviderCaseOwner;
  readonly result?: ProviderCaseResult;
  readonly selected?: boolean;
  readonly contact?: ProviderContactHistory;
  readonly contactOutcome?: ProviderContactOutcome;
}

/** What the audience of one search recorded for each Provider, and which Providers the agent must not offer. */
export interface ProviderHistoryRead
{
  readonly contributions: ReadonlyMap<string, readonly ProviderCaseHistoryContribution[]>;
  readonly anonymous: ReadonlyMap<string, ProviderAnonymousCaseHistory>;
  /** Providers any contact found closed or not theirs, in any agent. */
  readonly closedProviderIds: readonly string[];
  /** Providers the case refused, for this Case only. */
  readonly refusedProviderIds: readonly string[];
}

/** The history of each agent's Cases with a Provider, and the Providers a person or a group no longer wants. */
export interface IProviderHistoryRepository
{
  record(scope: ProviderHistoryScope, entry: ProviderHistoryEntry): Promise<void>;
  /**
   * The history of the requester's own Cases and the Group's, with the anonymous balance of every other Case. In a
   * personal Case (no `groupId`) it is the requester's own and that of every Group they belong to (`memberGroupIds`),
   * as in Jarvix.
   */
  read(
    scope: ProviderHistoryScope,
    requester: ProviderCaseOwner,
    groupId: string | null,
    workReference: string | null,
    memberGroupIds?: readonly string[],
  ): Promise<ProviderHistoryRead>;
  setPreference(
    scope: ProviderHistoryScope,
    owner: ProviderCaseOwner,
    providerId: string,
    preference: "PREFER" | "AVOID" | null,
  ): Promise<void>;
  preferences(
    scope: ProviderHistoryScope,
    owners: readonly ProviderCaseOwner[],
  ): Promise<ProviderSearchPreferences>;
  /** Erases a person: their Cases' history and their preferences. */
  erasePerson(scope: ProviderHistoryScope, personId: string): Promise<void>;
  /** Erases the Cases and the preferences of one Group. The Providers themselves are not this repository's. */
  eraseGroup(scope: ProviderHistoryScope, groupId: string): Promise<void>;
  /** Erases an agent: every history row, preference and neighbors offer it holds. Asking again changes nothing. */
  eraseAgent(scope: ProviderHistoryScope): Promise<void>;
  /**
   * Erases a customer: the history, the preferences and the neighbors offers of every agent of the platform and the
   * customer of the scope. It reaches the agents that the scope does not name, which is what the last agent's step needs.
   * Asking again changes nothing.
   */
  eraseTenant(scope: ProviderTenantScope): Promise<void>;
}
