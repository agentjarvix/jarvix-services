import type { Cashbook } from "../../entities/finance/cashbook.ts";
import type { CashbookOwners, FinanceScope } from "../../repositories/finance/i-finance-repository.ts";

/** What a call says about who is asking, as far as cashbooks are concerned. */
export interface CashbookCaller
{
  readonly applicationId: string;
  readonly tenantId: string;
  readonly personId?: string;
  readonly groupId?: string;
  readonly personGroupIds?: readonly string[];
  /** True only when the application said, in this call, that this person may see and change the tenant's cashbook. */
  readonly tenantCashbookAllowed: boolean;
}

/** Whose cashbooks a call opens, and who acts. */
export interface CashbookAudience
{
  readonly scope: FinanceScope;
  readonly owners: CashbookOwners;
  readonly actorId: string;
}

/**
 * In a group's conversation only that group's cashbooks open, because everyone there reads the answer: the person's own
 * and the tenant's do not, even when the application said the person may open the tenant's. In private, the person's own,
 * those of the groups they are in, and the tenant's only when the application said so. A call on nobody's behalf opens none.
 */
export function cashbookAudience(caller: CashbookCaller): CashbookAudience | null
{
  if (caller.personId === undefined) return null;
  const scope: FinanceScope = { applicationId: caller.applicationId, tenantId: caller.tenantId };
  const owners: CashbookOwners = caller.groupId === undefined
    ? {
      personIds: [caller.personId],
      groupIds: caller.personGroupIds ?? [],
      tenant: caller.tenantCashbookAllowed,
    }
    : { personIds: [], groupIds: [caller.groupId], tenant: false };
  return { scope, owners, actorId: caller.personId };
}

export function opens(owners: CashbookOwners, cashbook: Cashbook): boolean
{
  if (cashbook.ownerKind === "TENANT") return owners.tenant;
  const ownerId = cashbook.ownerId;
  if (ownerId === null) return false;
  return cashbook.ownerKind === "PERSON"
    ? owners.personIds.includes(ownerId)
    : owners.groupIds.includes(ownerId);
}
