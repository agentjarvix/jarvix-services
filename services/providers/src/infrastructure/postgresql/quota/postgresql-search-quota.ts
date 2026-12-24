import type pg from "pg";
import type {
  GooglePlacesQuotaAdmission,
  IGooglePlacesQuota,
  ITavilyQuota,
  TavilyQuotaReservation,
} from "../../../domain/repositories/provider/i-search-quota.ts";

const maximumMonthlyCap = 1000;

interface AdmissionRow
{
  readonly admission: GooglePlacesQuotaAdmission;
}

function checkCap(cap: number, name: string): void
{
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > maximumMonthlyCap)
  {
    throw new RangeError(`Invalid ${name} monthly cap`);
  }
}

/** Every call reserves one request of the billing month's cap; the billing month is Pacific time. */
export class PostgreSqlGooglePlacesQuota implements IGooglePlacesQuota
{
  constructor(private readonly pool: pg.Pool)
  {}

  async reserve(cap: number, timeoutMs: number): Promise<GooglePlacesQuotaAdmission>
  {
    checkCap(cap, "Google Places");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
    {
      throw new RangeError("Invalid Google Places quota timeout");
    }
    const client = await this.pool.connect();
    try
    {
      await client.query("BEGIN");
      await client.query(`SET LOCAL statement_timeout = ${String(timeoutMs)}`);
      // Read the billing month and the reservations only after acquiring the quota lock.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('providers:google-places-quota', 0))",
      );
      const result = await client.query<AdmissionRow>(
        `WITH billing_month AS (
           SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'America/Los_Angeles')::date AS month_start
         ), reservation AS (
           INSERT INTO public.google_places_quota_reservation (month_start)
           SELECT billing_month.month_start FROM billing_month
           WHERE (SELECT count(*) FROM public.google_places_quota_reservation AS prior
                  WHERE prior.month_start = billing_month.month_start) < $1
           RETURNING 1
         )
         SELECT CASE WHEN EXISTS (SELECT 1 FROM reservation) THEN 'RESERVED' ELSE 'EXHAUSTED' END AS admission`,
        [cap],
      );
      await client.query("COMMIT");
      const row = result.rows[0];
      if (row === undefined) throw new Error("Google Places quota returned no admission decision");
      return row.admission;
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
}

/** The receipt binds a provider refusal to the month of its reservation. */
export class PostgreSqlTavilyQuota implements ITavilyQuota
{
  constructor(private readonly pool: pg.Pool)
  {}

  async reserve(cap: number): Promise<TavilyQuotaReservation | null>
  {
    checkCap(cap, "Tavily");
    const result = await this.pool.query<TavilyQuotaReservation>(
      `INSERT INTO public.tavily_quota (month_start, reservations)
       VALUES (date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC')::date, 1)
       ON CONFLICT (month_start) DO UPDATE
       SET reservations = public.tavily_quota.reservations + 1
       WHERE public.tavily_quota.reservations < $1 AND NOT public.tavily_quota.provider_exhausted
       RETURNING to_char(month_start, 'YYYY-MM-DD') AS month`,
      [cap],
    );
    return result.rows[0] ?? null;
  }

  async exhaust(reservation: TavilyQuotaReservation): Promise<void>
  {
    await this.pool.query(
      "UPDATE public.tavily_quota SET provider_exhausted = true WHERE month_start = $1::date",
      [reservation.month],
    );
  }
}
