import { createHash } from "node:crypto";
import type pg from "pg";

interface PostgreSqlOwnershipRow
{
  readonly acquired: boolean;
}

export interface PostgreSqlOwnershipBusy
{
  readonly status: "busy";
}

export interface PostgreSqlOwnershipExecuted<Result>
{
  readonly status: "executed";
  readonly value: Result;
}

export type PostgreSqlOwnershipResult<Result> = PostgreSqlOwnershipBusy | PostgreSqlOwnershipExecuted<Result>;

/** Session-scoped exclusion shared by the two concrete SDK ownership operations. */
export async function withPostgreSqlOwnership<Result>(
  pool: pg.Pool,
  scope: readonly string[],
  execute: (signal: AbortSignal) => Promise<Result>,
  additionalScopes: readonly (readonly string[])[] = [],
): Promise<PostgreSqlOwnershipResult<Result>>
{
  const keys = [scope, ...additionalScopes].map((value) =>
    createHash("sha256").update(JSON.stringify(value)).digest().readBigInt64BE().toString()
  );
  const client = await pool.connect();
  const ownership = new AbortController();
  const onError = (error: Error): void => ownership.abort(error);
  const onEnd = (): void => ownership.abort(new Error("PostgreSQL execution ownership connection ended"));
  client.on("error", onError);
  client.on("end", onEnd);
  const acquired: string[] = [];
  try
  {
    for (const key of keys)
    {
      const result = await client.query<PostgreSqlOwnershipRow>(
        "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
        [key],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("PostgreSQL returned no execution ownership result");
      if (!row.acquired) return { status: "busy" };
      acquired.push(key);
    }
    ownership.signal.throwIfAborted();
    const value = await execute(ownership.signal);
    ownership.signal.throwIfAborted();
    return { status: "executed", value };
  }
  finally
  {
    try
    {
      if (!ownership.signal.aborted)
      {
        for (const key of acquired.reverse())
        {
          await client.query("SELECT pg_advisory_unlock($1::bigint)", [key]);
        }
      }
    }
    finally
    {
      // Never return a potentially locked session to the pool, even after a query failure.
      client.release(true);
      client.removeListener("error", onError);
      client.removeListener("end", onEnd);
    }
  }
}
