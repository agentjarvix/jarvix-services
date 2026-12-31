export type CashbookOwnerKind = "PERSON" | "GROUP" | "TENANT";

/** A person's, group's or agent's record of money in one currency. The agent's has no owner id. */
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
