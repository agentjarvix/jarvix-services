import type pg from "pg";
import type { ICityLoadRequests } from "../../domain/repositories/provider/i-city-load-requests.ts";

/** Calls the one function the answering login may call on the pipeline; it holds no grant on the tables. */
export class PostgreSqlCityLoadRequests implements ICityLoadRequests
{
  constructor(private readonly pool: pg.Pool)
  {}

  async request(cityRegionId: string): Promise<void>
  {
    await this.pool.query("SELECT ingestion.request_city_load($1::uuid)", [cityRegionId]);
  }
}
