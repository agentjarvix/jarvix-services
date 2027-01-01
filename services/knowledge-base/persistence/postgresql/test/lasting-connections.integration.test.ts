import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { lastingPool } from "../../../src/infrastructure/postgresql/lasting-connections.ts";
import { type DatabaseEnvironment, startDatabaseEnvironment } from "../support/database-environment.ts";

interface ProcessRow
{
  readonly pid: number;
}

let environment: DatabaseEnvironment;

beforeAll(async () =>
{
  environment = await startDatabaseEnvironment();
}, 300000);

afterAll(async () =>
{
  await environment.stop();
}, 300000);

/** The process of the server that answers a pool's first and its second question, with the same wait between them. */
async function processesAcross(pool: pg.Pool): Promise<readonly [number | undefined, number | undefined]>
{
  const first = await pool.query<ProcessRow>("SELECT pg_backend_pid() AS pid");
  // The node-postgres default closes an idle connection after 10 seconds.
  await delay(11_000);
  const second = await pool.query<ProcessRow>("SELECT pg_backend_pid() AS pid");
  return [first.rows[0]?.pid, second.rows[0]?.pid];
}

it(
  "keeps an idle connection for the run of the next minute, where the driver's default closes it after 10 seconds",
  async () =>
  {
    const url = environment.connectionUrl("knowledge");
    const lasting = lastingPool(url, 5);
    const control = new pg.Pool({ connectionString: url, max: 5 });
    try
    {
      const [[keptFirst, keptSecond], [controlFirst, controlSecond]] = await Promise.all([
        processesAcross(lasting),
        processesAcross(control),
      ]);
      expect(keptSecond).toBe(keptFirst);
      // The control shows the wait is long enough: a pool with the driver's defaults got a new connection.
      expect(controlSecond).not.toBe(controlFirst);
    }
    finally
    {
      await Promise.all([lasting.end(), control.end()]);
    }
  },
  60000,
);
