import type { ServiceCaller } from "@agentjarvix/sdk/access";
import { type CashbookAudience, cashbookAudience } from "../../domain/services/finance/cashbook-audience.ts";

/**
 * Whose cashbooks a call opens. The agent's own opens only when the platform said, in this call, that the person may:
 * `agentAccess` is that, set by the Runtime only in a private conversation, or by the platform itself when it calls direct.
 * Anything else, and a group's conversation whatever it says, opens none of the agent's. `run` is information, never a
 * condition.
 */
export function financesAudience(caller: ServiceCaller): CashbookAudience | null
{
  return cashbookAudience({
    platformId: caller.platformId,
    agentId: caller.agentId,
    ...(caller.personId === undefined ? {} : { personId: caller.personId }),
    ...(caller.groupId === undefined ? {} : { groupId: caller.groupId }),
    ...(caller.personGroupIds === undefined ? {} : { personGroupIds: caller.personGroupIds }),
    agentCashbookAllowed: caller.agentAccess === true,
  });
}
