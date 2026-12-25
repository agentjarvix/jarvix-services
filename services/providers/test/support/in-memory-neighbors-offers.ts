import type {
  INeighborsOffers,
  NeighborsOffer,
} from "../../src/domain/repositories/provider/i-neighbors-offers.ts";
import type { ProviderHistoryScope } from "../../src/domain/repositories/provider/i-provider-history-repository.ts";

/** What the service keeps of the neighbors question, in memory, for tests that do not need a database. */
export class InMemoryNeighborsOffers implements INeighborsOffers
{
  private readonly offers = new Map<string, NeighborsOffer>();

  private key(scope: ProviderHistoryScope, work: string): string
  {
    return JSON.stringify([scope.applicationId, scope.tenantId, work]);
  }

  read(scope: ProviderHistoryScope, work: string): Promise<NeighborsOffer | null>
  {
    return Promise.resolve(this.offers.get(this.key(scope, work)) ?? null);
  }

  offer(scope: ProviderHistoryScope, work: string, messageId: string | null): Promise<void>
  {
    this.offers.set(this.key(scope, work), { messageId });
    return Promise.resolve();
  }

  clear(scope: ProviderHistoryScope, work: string): Promise<void>
  {
    this.offers.delete(this.key(scope, work));
    return Promise.resolve();
  }
}
