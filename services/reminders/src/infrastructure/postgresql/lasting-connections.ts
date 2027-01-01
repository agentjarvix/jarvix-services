import pg from "pg";

/**
 * The pools that the jobs of each minute use: an idle connection stays open until the next run, which finds the
 * catalogs already loaded. One whose other end is gone is found while it is idle, because the system by itself would
 * only look after hours.
 */
const lastingConnections = {
  idleTimeoutMillis: 120_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 30_000,
} as const;

/** A pool whose idle connections last for the run of the next minute. */
export function lastingPool(connectionString: string, max: number): pg.Pool
{
  return new pg.Pool({ ...lastingConnections, connectionString, max });
}
