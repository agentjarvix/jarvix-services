export type GooglePlacesQuotaAdmission = "RESERVED" | "EXHAUSTED";

/** Every Places call reserves one request of the billing month's cap; the count is the service's, not an agent's. */
export interface IGooglePlacesQuota
{
  reserve(cap: number, timeoutMs: number): Promise<GooglePlacesQuotaAdmission>;
}

export interface TavilyQuotaReservation
{
  readonly month: string;
}

/** The receipt binds a provider refusal to the month of its reservation. */
export interface ITavilyQuota
{
  reserve(cap: number): Promise<TavilyQuotaReservation | null>;
  exhaust(reservation: TavilyQuotaReservation): Promise<void>;
}
