import pg from "pg";

const margin = 100;

interface DatabaseClock
{
  readonly now: string;
}

/**
 * Waits until a run lease has lapsed. The lease expires by the database clock, which the test host's clock only
 * approximates (a remote test database runs about a tenth of a second behind this host), so the wait asks the database.
 */
export async function waitForLeaseExpiry(databaseUrl: string, leaseExpiresAt: number): Promise<void>
{
  if (leaseExpiresAt <= 0) return;
  // A client of its own: callers may hold every connection of their pools inside an ownership guard.
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try
  {
    for (;;)
    {
      const result = await client.query<DatabaseClock>(
        "SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now",
      );
      const remaining = leaseExpiresAt - Number(result.rows[0]?.now);
      if (remaining < 0) return;
      await new Promise((resolve) => setTimeout(resolve, remaining + margin));
    }
  }
  finally
  {
    await client.end();
  }
}
