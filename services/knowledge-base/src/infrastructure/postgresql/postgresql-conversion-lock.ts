import type pg from "pg";
import type { ConversionLease, ConversionLock } from "../../application/sources/file-reader.ts";

/** The key of the advisory lock that stands for Docling: one value for the whole database, whatever the pod. */
export const conversionLockKey = "7331204001";

interface LockedRow
{
  readonly locked: boolean;
}

/**
 * Docling converts one file at a time across every `check` pod, as it does with one process: a session-level advisory
 * lock on a connection of its own. Nothing is kept in a table and nothing is renewed; a pod that dies closes its
 * connection and the lock goes with it. It is never waited for: a pass whose lock is taken goes on with sites. It
 * needs a connection that is not behind a pooler in transaction mode.
 */
export class PostgreSqlConversionLock implements ConversionLock
{
  public constructor(private readonly pool: pg.Pool)
  {}

  public async tryAcquire(): Promise<ConversionLease | null>
  {
    const client = await this.pool.connect();
    try
    {
      const result = await client.query<LockedRow>(
        "SELECT pg_try_advisory_lock($1::bigint) AS locked",
        [
          conversionLockKey,
        ],
      );
      if (result.rows[0]?.locked !== true)
      {
        client.release();
        return null;
      }
    }
    catch (error)
    {
      client.release(true);
      throw error;
    }
    return {
      release: async () =>
      {
        try
        {
          await client.query("SELECT pg_advisory_unlock($1::bigint)", [conversionLockKey]);
          client.release();
        }
        catch
        {
          // A connection that cannot say it unlocked is closed, and closing it releases the lock.
          client.release(true);
        }
      },
    };
  }
}
