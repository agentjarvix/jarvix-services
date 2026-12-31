import pg from "pg";
import type {
  FinishedRequest,
  GivenRequest,
  IBrowserLine,
  LineRequest,
  MachineUse,
  PlaceKind,
  RequestOutcome,
  UsagePeriod,
} from "../../domain/repositories/i-browser-line.ts";

const channel = "browser_line";
/** How long to wait before listening again after the connection was lost. */
const listenAgainMs = 2000;
/** How many tenants to try when another pod took the place of the first one. */
const attempts = 3;

export interface BrowserLineSettings
{
  readonly connectionString: string;
  /** A pod that said nothing for this long is dead. */
  readonly deadAfterSeconds: number;
  /** How long a request that ended is kept, for whoever still has to ask how long it took. */
  readonly keepDays: number;
  readonly failed: (error: unknown) => void;
}

interface TenantRow
{
  readonly platform_id: string;
  readonly tenant_id: string;
}

interface GivenRow
{
  readonly id: string;
  readonly client_id: string;
}

interface OutcomeRow
{
  readonly id: string;
  readonly pod: string | null;
}

interface IdRow
{
  readonly id: string;
}

interface SecondsRow
{
  readonly seconds: number | null;
}

interface FinishedRow
{
  readonly id: string;
  readonly tenant_id: string;
  readonly agent_id: string | null;
  readonly ended_at: Date;
  readonly seconds: number;
}

/** The whole seconds a place was held, rounded up; none for a request that never had one. */
const secondsHeld = "coalesce(ceil(extract(epoch FROM ended_at - started_at)), 0)::integer";

/** A request that may still get a place in the pod $2. */
const mayBeServed =
  `request.state = 'WAITING' AND request.kind = $1 AND request.deadline_at > clock_timestamp()
  AND request.seen_at > clock_timestamp() - make_interval(secs => $3)
  AND (request.kind = 'SESSION' OR request.asked_pod = $2)`;

/** The tenant of a request has fewer places than its most, and so has its person, when it is for one: a person is of one
 * agent, and another agent may have someone else by the same id. */
const belowItsMost = `request.tenant_most > (
  SELECT count(*) FROM browser_request AS held
  WHERE held.state = 'RUNNING' AND held.kind = request.kind
    AND held.platform_id = request.platform_id AND held.tenant_id = request.tenant_id)
AND (request.person_id IS NULL OR request.person_most > (
  SELECT count(*) FROM browser_request AS held
  WHERE held.state = 'RUNNING' AND held.kind = request.kind AND held.platform_id = request.platform_id
    AND held.tenant_id = request.tenant_id AND held.agent_id IS NOT DISTINCT FROM request.agent_id
    AND held.person_id = request.person_id))`;

const nextTenant = `SELECT turn.platform_id, turn.tenant_id FROM browser_tenant_turn AS turn
WHERE turn.kind = $1 AND EXISTS (
  SELECT 1 FROM browser_request AS request
  WHERE request.platform_id = turn.platform_id AND request.tenant_id = turn.tenant_id
    AND ${mayBeServed} AND ${belowItsMost})
ORDER BY turn.last_served_at, turn.platform_id, turn.tenant_id
LIMIT 1 FOR UPDATE OF turn SKIP LOCKED`;

const giveToOldest = `UPDATE browser_request
SET state = 'RUNNING', pod = $2, started_at = clock_timestamp(), seen_at = clock_timestamp()
WHERE id = (
  SELECT request.id FROM browser_request AS request
  WHERE request.platform_id = $4 AND request.tenant_id = $5 AND ${mayBeServed} AND ${belowItsMost}
  ORDER BY request.requested_at, request.id
  LIMIT 1 FOR UPDATE OF request SKIP LOCKED)
RETURNING id, client_id`;

/** The line in PostgreSQL, in the service's own schema. Every notice only wakes the pods up: what they do is read again. */
export class PostgreSqlBrowserLine implements IBrowserLine
{
  private readonly pool: pg.Pool;
  private listener: pg.Client | null = null;
  private listenAgain: NodeJS.Timeout | null = null;
  private closed = false;

  public constructor(private readonly settings: BrowserLineSettings)
  {
    this.pool = new pg.Pool({
      connectionString: settings.connectionString,
      max: 4,
      connectionTimeoutMillis: 3000,
      query_timeout: 5000,
    });
    // An idle connection that breaks is replaced by the pool; without this it would end the process.
    this.pool.on("error", settings.failed);
  }

  private async notify(): Promise<void>
  {
    await this.pool.query("SELECT pg_notify($1, '')", [channel]);
  }

  public async enter(request: LineRequest): Promise<void>
  {
    await this.pool.query(
      `INSERT INTO browser_tenant_turn (platform_id, tenant_id, kind) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [request.platformId, request.tenantId, request.kind],
    );
    await this.pool.query(
      `INSERT INTO browser_request
         (id, client_id, platform_id, tenant_id, kind, tenant_most, asked_pod, deadline_at, person_id, person_most,
          agent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + make_interval(secs => $8), $9, $10, $11)`,
      [
        request.id,
        request.clientId,
        request.platformId,
        request.tenantId,
        request.kind,
        request.tenantMost,
        request.pod,
        request.waitMs / 1000,
        request.personId ?? null,
        request.personMost,
        request.agentId,
      ],
    );
    // The pod that was asked looks for itself; only a session may be served by another one.
    if (request.kind === "SESSION") await this.notify();
  }

  public async giveNext(kind: PlaceKind, pod: string): Promise<GivenRequest | null>
  {
    const client = await this.pool.connect();
    let broken = false;
    try
    {
      for (let attempt = 0; attempt < attempts; attempt += 1)
      {
        await client.query("BEGIN");
        const served = [kind, pod, this.settings.deadAfterSeconds];
        const tenant = (await client.query<TenantRow>(nextTenant, served)).rows[0];
        if (tenant === undefined)
        {
          await client.query("ROLLBACK");
          return null;
        }
        // Counted again now that the tenant's turn is held: another pod may have served it since the first count.
        const given = (await client.query<GivenRow>(giveToOldest, [
          ...served,
          tenant.platform_id,
          tenant.tenant_id,
        ])).rows[0];
        if (given === undefined)
        {
          await client.query("ROLLBACK");
          continue;
        }
        await client.query(
          `UPDATE browser_tenant_turn SET last_served_at = clock_timestamp()
           WHERE kind = $1 AND platform_id = $2 AND tenant_id = $3`,
          [kind, tenant.platform_id, tenant.tenant_id],
        );
        if (kind === "SESSION") await client.query("SELECT pg_notify($1, '')", [channel]);
        await client.query("COMMIT");
        return { id: given.id, clientId: given.client_id };
      }
      return null;
    }
    catch (error)
    {
      // Closing the connection undoes whatever it had open.
      broken = true;
      throw error;
    }
    finally
    {
      client.release(broken);
    }
  }

  public async outcomes(ids: readonly string[]): Promise<readonly RequestOutcome[]>
  {
    const result = await this.pool.query<OutcomeRow>(
      `SELECT id, CASE WHEN state = 'RUNNING' THEN pod END AS pod FROM browser_request
       WHERE id = ANY($1::uuid[]) AND state <> 'WAITING'`,
      [ids],
    );
    return result.rows;
  }

  public async end(id: string): Promise<number | null>
  {
    const ended = await this.pool.query<SecondsRow>(
      `UPDATE browser_request SET state = 'DONE', ended_at = clock_timestamp(), person_id = NULL
       WHERE id = $1 AND state <> 'DONE' RETURNING ${secondsHeld} AS seconds`,
      [id],
    );
    const row = ended.rows[0];
    if (row !== undefined)
    {
      await this.notify();
      return row.seconds;
    }
    const before = await this.pool.query<SecondsRow>(
      `SELECT ${secondsHeld} AS seconds FROM browser_request WHERE id = $1 AND state = 'DONE'`,
      [id],
    );
    return before.rows[0]?.seconds ?? null;
  }

  public async keepAlive(ids: readonly string[]): Promise<readonly string[]>
  {
    const result = await this.pool.query<IdRow>(
      `UPDATE browser_request SET seen_at = clock_timestamp()
       WHERE id = ANY($1::uuid[]) AND state <> 'DONE' RETURNING id`,
      [ids],
    );
    return result.rows.map((row) => row.id);
  }

  public async sweep(): Promise<void>
  {
    // A place is counted only until the last sign of life of its pod.
    const dead = await this.pool.query(
      `UPDATE browser_request SET state = 'DONE', ended_at = greatest(seen_at, started_at), person_id = NULL
       WHERE state <> 'DONE' AND (seen_at < clock_timestamp() - make_interval(secs => $1)
         OR (state = 'WAITING' AND deadline_at < clock_timestamp()))`,
      [this.settings.deadAfterSeconds],
    );
    if ((dead.rowCount ?? 0) > 0) await this.notify();
    await this.pool.query(
      "DELETE FROM browser_request WHERE state = 'DONE' AND ended_at < clock_timestamp() - make_interval(days => $1)",
      [this.settings.keepDays],
    );
  }

  public async useOf(id: string, clientId: string): Promise<MachineUse | null>
  {
    const result = await this.pool.query<SecondsRow>(
      `SELECT CASE WHEN state = 'DONE' THEN ${secondsHeld} END AS seconds FROM browser_request
       WHERE id = $1 AND client_id = $2`,
      [id, clientId],
    );
    const row = result.rows[0];
    return row === undefined ? null : { machineSeconds: row.seconds };
  }

  public async finished(period: UsagePeriod, limit: number): Promise<readonly FinishedRequest[]>
  {
    const result = await this.pool.query<FinishedRow>(
      `SELECT id, tenant_id, agent_id, ended_at, ${secondsHeld} AS seconds FROM browser_request
       WHERE state = 'DONE' AND started_at IS NOT NULL AND ended_at >= $1 AND ended_at < $2
         AND platform_id = $5
         AND ($3::uuid IS NULL
           OR (ended_at, id) > (SELECT last.ended_at, last.id FROM browser_request AS last WHERE last.id = $3))
       ORDER BY ended_at, id LIMIT $4`,
      [period.from, period.to, period.after ?? null, limit, period.platformId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      agentId: row.agent_id,
      endedAt: row.ended_at.toISOString(),
      machineSeconds: row.seconds,
    }));
  }

  public listen(changed: () => void): void
  {
    if (this.closed) return;
    const client = new pg.Client({
      connectionString: this.settings.connectionString,
      connectionTimeoutMillis: 3000,
      keepAlive: true,
    });
    this.listener = client;
    // The pods also look by themselves every little while, so what is missed meanwhile only takes longer.
    const again = (): void =>
    {
      if (this.closed || this.listener !== client) return;
      this.listener = null;
      void client.end().catch(() => undefined);
      this.listenAgain = setTimeout(() => this.listen(changed), listenAgainMs);
    };
    client.on("notification", changed);
    client.on("error", (error) =>
    {
      this.settings.failed(error);
      again();
    });
    client.on("end", again);
    client.connect().then(() => client.query(`LISTEN ${channel}`)).then(changed, (error: unknown) =>
    {
      this.settings.failed(error);
      again();
    });
  }

  public async close(): Promise<void>
  {
    this.closed = true;
    if (this.listenAgain !== null) clearTimeout(this.listenAgain);
    await this.listener?.end().catch(() => undefined);
    await this.pool.end();
  }
}
