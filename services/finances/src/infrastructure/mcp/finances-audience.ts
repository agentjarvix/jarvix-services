import type { ServiceCaller } from "@agentjarvix/sdk/access";
import { type CashbookAudience, cashbookAudience } from "../../domain/services/finance/cashbook-audience.ts";

/**
 * Whose cashbooks a call opens. The tenant's own opens only when the application said, in this call, that the person may:
 * `tenantAccess` is that, set by the Runtime only in a private conversation, or by the application itself when it calls direct.
 * Anything else, and a group's conversation whatever it says, opens none of the tenant's. `run` is information, never a
 * condition.
 */
export function financesAudience(caller: ServiceCaller): CashbookAudience | null
{
  return cashbookAudience({
    applicationId: caller.applicationId,
    tenantId: caller.tenantId,
    ...(caller.personId === undefined ? {} : { personId: caller.personId }),
    ...(caller.groupId === undefined ? {} : { groupId: caller.groupId }),
    ...(caller.personGroupIds === undefined ? {} : { personGroupIds: caller.personGroupIds }),
    tenantCashbookAllowed: caller.tenantAccess === true,
  });
}
