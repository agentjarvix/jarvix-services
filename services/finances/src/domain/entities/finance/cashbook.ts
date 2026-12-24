export type CashbookOwnerKind = "PERSON" | "GROUP" | "TENANT";

/** A person's, group's or tenant's record of money in one currency. The tenant's has no owner id. */
export interface Cashbook
{
  readonly id: string;
  readonly ownerKind: CashbookOwnerKind;
  readonly ownerId: string | null;
  readonly name: string;
  readonly currency: string;
  readonly createdAt: Date;
}

export type NewCashbook = Omit<Cashbook, "id" | "createdAt">;
