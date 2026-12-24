import type { FinanceScope, IFinanceRepository } from "../../repositories/finance/i-finance-repository.ts";
import type { IReceiptStorage } from "../../repositories/finance/i-receipt-storage.ts";

/**
 * What erasing leaves of the cashbooks. A person's own cashbooks go with their receipts; in a group's and in the
 * tenant's the transactions stay, without who told them. A group's cashbooks go. The receipt files go with their rows.
 */
export class FinanceErasure
{
  constructor(private readonly repository: IFinanceRepository, private readonly storage: IReceiptStorage)
  {}

  /** How many receipt files went. */
  async erasePerson(scope: FinanceScope, personId: string): Promise<number>
  {
    const keys = await this.repository.receiptKeysOfPerson(scope, personId);
    await this.storage.delete(keys);
    await this.repository.erasePerson(scope, personId);
    return keys.length;
  }

  async eraseGroup(scope: FinanceScope, groupId: string): Promise<number>
  {
    const keys = await this.repository.receiptKeysOfGroup(scope, groupId);
    await this.storage.delete(keys);
    await this.repository.eraseGroup(scope, groupId);
    return keys.length;
  }
}
