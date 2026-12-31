import type { PlatformCaller, ServiceCaller } from "@agentjarvix/sdk/access";
import { type CashbookAudience, cashbookAudience } from "../../domain/services/finance/cashbook-audience.ts";

/** A caller that names its customer: the service keeps everything by platform, customer and agent, so a call without one is refused. */
export interface CustomerServiceCaller extends ServiceCaller
{
  readonly tenantId: string;
}

/** As `CustomerServiceCaller`, for the platform's own path, where the agent may be missing: the call is for the whole customer. */
export interface PlatformCustomerCaller extends PlatformCaller
{
  readonly tenantId: string;
}

/**
 * Whose cashbooks a call opens. The agent's own opens only when the platform said, in this call, that the person may:
 * `agentAccess` is that, set by the Runtime only in a private conversation, or by the platform itself when it calls direct.
 * Anything else, and a group's conversation whatever it says, opens none of the agent's. `run` is information, never a
 * condition.
 */
export function financesAudience(caller: CustomerServiceCaller): CashbookAudience | null
{
  return cashbookAudience({
    platformId: caller.platformId,
    tenantId: caller.tenantId,
    agentId: caller.agentId,
    ...(caller.personId === undefined ? {} : { personId: caller.personId }),
    ...(caller.groupId === undefined ? {} : { groupId: caller.groupId }),
    ...(caller.personGroupIds === undefined ? {} : { personGroupIds: caller.personGroupIds }),
    agentCashbookAllowed: caller.agentAccess === true,
  });
}
