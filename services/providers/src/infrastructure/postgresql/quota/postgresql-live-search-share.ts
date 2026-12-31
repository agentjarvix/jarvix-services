import type pg from "pg";
import type {
  ILiveSearchShare,
  LiveSearchAdmission,
  LiveSearchShareSettings,
} from "../../../domain/repositories/provider/i-live-search-share.ts";
import type { ProviderTenantScope } from "../../../domain/repositories/provider/i-provider-history-repository.ts";

interface MonthRow
{
  readonly month_start: string;
  readonly shared_reservations: number;
  readonly reserved_reservations: number;
}

interface CountRow
{
  readonly reservations: number;
}

/** The refusal of settings that cannot share the month: they stop the service from starting. */
export function checkLiveSearchShareSettings(settings: LiveSearchShareSettings): void
{
  const { monthlyTotal, reserve, perCustomer, reservedPlatformIds } = settings;
  for (const [name, value] of [["total", monthlyTotal], ["per customer", perCustomer]] as const)
  {
    if (!Number.isSafeInteger(value) || value < 1)
    {
      throw new RangeError(`The live search ${name} is not a positive integer`);
    }
  }
  if (!Number.isSafeInteger(reserve) || reserve < 0)
  {
    throw new RangeError("The live search reserve is not a count");
  }
  if (reserve >= monthlyTotal) throw new RangeError("The live search reserve is not below the total");
  if (reserve > 0 && reservedPlatformIds.length === 0)
  {
    throw new RangeError("The live search reserve names no platform to keep it for");
  }
}

/**
 * One place of the month for each live search. The month is the UTC month of the account the web source shares, and
 * the month's row of tavily_quota is what the admission locks: every admission waits its turn there, in any pod, and
 * none can take a place another has taken. The customers' counts are kept by platform and customer with row-level
 * security; the two numbers of what all customers used together are the service's.
 */
export class PostgreSqlLiveSearchShare implements ILiveSearchShare
{
  constructor(private readonly pool: pg.Pool, private readonly settings: LiveSearchShareSettings)
  {
    checkLiveSearchShareSettings(settings);
  }

  async admit(scope: ProviderTenantScope): Promise<LiveSearchAdmission>
  {
    const client = await this.pool.connect();
    try
    {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.platform_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.agent_id', '', true)",
        [scope.platformId, scope.tenantId],
      );
      // The month's row is made if it is not there, and held until the end of this transaction.
      const month = (await client.query<MonthRow>(
        `INSERT INTO tavily_quota (month_start, reservations)
         VALUES (date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC')::date, 0)
         ON CONFLICT (month_start) DO UPDATE SET reservations = tavily_quota.reservations
         RETURNING to_char(month_start, 'YYYY-MM-DD') AS month_start, shared_reservations, reserved_reservations`,
      )).rows[0];
      if (month === undefined) throw new Error("The month's live search row was not returned");
      const own = (await client.query<CountRow>(
        `SELECT reservations FROM live_search_use WHERE month_start = $1::date AND platform_id = $2 AND tenant_id = $3`,
        [month.month_start, scope.platformId, scope.tenantId],
      )).rows[0]?.reservations ?? 0;
      const draw = this.drawFrom(scope, month, own);
      if (draw === "REFUSED")
      {
        await client.query("COMMIT");
        return "REFUSED";
      }
      await client.query(
        draw === "RESERVE"
          ? "UPDATE tavily_quota SET reserved_reservations = reserved_reservations + 1 WHERE month_start = $1::date"
          : "UPDATE tavily_quota SET shared_reservations = shared_reservations + 1 WHERE month_start = $1::date",
        [month.month_start],
      );
      await client.query(
        `INSERT INTO live_search_use (month_start, platform_id, tenant_id, reservations)
         VALUES ($1::date, $2, $3, 1)
         ON CONFLICT (month_start, platform_id, tenant_id) DO UPDATE SET reservations = live_search_use.reservations + 1`,
        [month.month_start, scope.platformId, scope.tenantId],
      );
      await client.query("COMMIT");
      return "ADMITTED";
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

  /**
   * A reserved platform takes the part kept for it first and then what the customers have not used; any other customer
   * takes only from what the customers share, and only while it is under its own most.
   */
  private drawFrom(scope: ProviderTenantScope, month: MonthRow, own: number): "RESERVE" | "SHARED" | "REFUSED"
  {
    const { monthlyTotal, reserve, perCustomer, reservedPlatformIds } = this.settings;
    const shared = monthlyTotal - reserve;
    if (reservedPlatformIds.includes(scope.platformId))
    {
      if (month.reserved_reservations < reserve) return "RESERVE";
      return month.shared_reservations < shared ? "SHARED" : "REFUSED";
    }
    return month.shared_reservations < shared && own < perCustomer ? "SHARED" : "REFUSED";
  }
}
