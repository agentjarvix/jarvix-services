import type { ProviderTenantScope } from "./i-provider-history-repository.ts";

/** Whether a search may go on to the live sources this month. */
export type LiveSearchAdmission = "ADMITTED" | "REFUSED";

/**
 * How the month's live searches are shared. The month's total is what the service may spend; part of it is kept for the
 * platforms the operator names, and no one customer may use more than a most of its own. None of the numbers names a
 * customer, and no platform is named in the code.
 */
export interface LiveSearchShareSettings
{
  /** What the service may spend in the month, all together. */
  readonly monthlyTotal: number;
  /** The part of the total only the reserved platforms may take. */
  readonly reserve: number;
  /** The most one customer may use in the month; the reserved platforms' customers are not held to it. */
  readonly perCustomer: number;
  readonly reservedPlatformIds: readonly string[];
}

/** Each live search takes one place of the month, whichever source it reads; a refused search answers with the catalog. */
export interface ILiveSearchShare
{
  admit(scope: ProviderTenantScope): Promise<LiveSearchAdmission>;
}
