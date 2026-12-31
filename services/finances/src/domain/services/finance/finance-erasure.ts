import type {
  FinanceScope,
  FinanceTenantScope,
  IFinanceRepository,
} from "../../repositories/finance/i-finance-repository.ts";
import type { IReceiptStorage } from "../../repositories/finance/i-receipt-storage.ts";

/**
 * What erasing leaves of the cashbooks. A person's own cashbooks go with their receipts; in a group's and in the
 * agent's the transactions stay, without who told them. A group's cashbooks go. An erased agent keeps nothing: all its
 * cashbooks go. The receipt files go with their rows.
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

  /** Erases everything the agent of the scope kept. Erasing it again finds nothing and changes nothing. */
  async eraseAgent(scope: FinanceScope): Promise<number>
  {
    const keys = await this.repository.receiptKeysOfAgent(scope);
    await this.storage.delete(keys);
    await this.repository.eraseAgent(scope);
    return keys.length;
  }

  /**
   * Erases everything the customer of the scope kept, whichever agent kept it: the last agent's step, which leaves
   * nothing behind when an agent was erased before this service could be told. Erasing again changes nothing.
   */
  async eraseTenant(scope: FinanceTenantScope): Promise<number>
  {
    const keys = await this.repository.receiptKeysOfTenant(scope);
    await this.storage.delete(keys);
    await this.repository.eraseTenant(scope);
    return keys.length;
  }
}
