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
    return this.remove(await this.repository.erasePerson(scope, personId));
  }

  async eraseGroup(scope: FinanceScope, groupId: string): Promise<number>
  {
    return this.remove(await this.repository.eraseGroup(scope, groupId));
  }

  private async remove(keys: readonly string[]): Promise<number>
  {
    await this.storage.delete(keys);
    return keys.length;
  }
}
