import type pg from "pg";
import type {
  INeighborsOffers,
  NeighborsOffer,
} from "../../../domain/repositories/provider/i-neighbors-offers.ts";
import type { ProviderHistoryScope } from "../../../domain/repositories/provider/i-provider-history-repository.ts";

interface OfferRow
{
  readonly message_id: string | null;
}

/** Keeps, for each work of a tenant, whether its last search offered the neighbors question, behind the tenant's row-level security. */
export class PostgreSqlNeighborsOffers implements INeighborsOffers
{
  constructor(private readonly pool: pg.Pool)
  {}

  private async inTenant<Result>(
    scope: ProviderHistoryScope,
    operation: (client: pg.PoolClient) => Promise<Result>,
  ): Promise<Result>
  {
    const client = await this.pool.connect();
    try
    {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.application_id', $1, true), set_config('app.tenant_id', $2, true)",
        [scope.applicationId, scope.tenantId],
      );
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    }
    catch (error)
    {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    finally
    {
      client.release();
    }
  }

  read(scope: ProviderHistoryScope, work: string): Promise<NeighborsOffer | null>
  {
    return this.inTenant(scope, async (client) =>
    {
      const result = await client.query<OfferRow>(
        "SELECT message_id FROM public.neighbors_offer WHERE work_reference = $1",
        [work],
      );
      const row = result.rows[0];
      return row === undefined ? null : { messageId: row.message_id };
    });
  }

  offer(scope: ProviderHistoryScope, work: string, messageId: string | null): Promise<void>
  {
    return this.inTenant(scope, async (client) =>
    {
      await client.query(
        `INSERT INTO public.neighbors_offer (work_reference, message_id) VALUES ($1, $2)
         ON CONFLICT (application_id, tenant_id, work_reference)
         DO UPDATE SET message_id = EXCLUDED.message_id, offered_at = now()`,
        [work, messageId],
      );
    });
  }

  clear(scope: ProviderHistoryScope, work: string): Promise<void>
  {
    return this.inTenant(scope, async (client) =>
    {
      await client.query("DELETE FROM public.neighbors_offer WHERE work_reference = $1", [work]);
    });
  }
}
