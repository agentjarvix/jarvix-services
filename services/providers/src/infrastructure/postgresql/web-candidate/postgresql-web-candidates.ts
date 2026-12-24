import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { ProviderHistoryScope } from "../../../domain/repositories/provider/i-provider-history-repository.ts";
import type {
  IWebCandidates,
  KeptWebCandidate,
  WebCandidateToKeep,
} from "../../../domain/repositories/provider/i-web-candidates.ts";

interface KeptRow
{
  readonly id: string;
  readonly url: string;
  readonly phone: string;
  readonly title: string;
  readonly excerpt: string;
  readonly created_at: Date;
}

/** Keeps the pages one tenant's searches returned for a short time, behind the tenant's row-level security. */
export class PostgreSqlWebCandidates implements IWebCandidates
{
  constructor(private readonly pool: pg.Pool, private readonly timeToLiveSeconds: number)
  {
    if (!Number.isSafeInteger(timeToLiveSeconds) || timeToLiveSeconds < 1)
    {
      throw new RangeError("Invalid web candidate time to live");
    }
  }

  private async inTenant<Result>(
    scope: ProviderHistoryScope,
    operation: (client: pg.PoolClient) => Promise<Result>,
  ): Promise<Result>
  {
    const client = await this.pool.connect();
    try
    {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.application_id', $1, true), set_config('app.tenant_id', $2, true)",
        [scope.applicationId, scope.tenantId],
      );
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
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

  async keep(
    scope: ProviderHistoryScope,
    candidates: readonly WebCandidateToKeep[],
  ): Promise<readonly string[]>
  {
    const ids = candidates.map(() => randomUUID());
    return this.inTenant(scope, async (client) =>
    {
      // The tenant's expired rows go with the next keep: nothing else needs to run.
      await client.query("DELETE FROM public.web_candidate WHERE expires_at <= now()");
      if (candidates.length > 0)
      {
        await client.query(
          `INSERT INTO public.web_candidate (id, url, phone, title, excerpt, expires_at)
           SELECT id, url, phone, title, excerpt, now() + make_interval(secs => $6)
           FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])
             AS kept(id, url, phone, title, excerpt)`,
          [
            ids,
            candidates.map(({ url }) => url),
            candidates.map(({ phone }) => phone),
            candidates.map(({ title }) => title),
            candidates.map(({ excerpt }) => excerpt),
            this.timeToLiveSeconds,
          ],
        );
      }
      return ids;
    });
  }

  async take(scope: ProviderHistoryScope, id: string): Promise<KeptWebCandidate | null>
  {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) return null;
    return this.inTenant(scope, async (client) =>
    {
      const result = await client.query<KeptRow>(
        "SELECT id, url, phone, title, excerpt, created_at FROM public.web_candidate WHERE id = $1 AND expires_at > now()",
        [id],
      );
      const row = result.rows[0];
      return row === undefined
        ? null
        : {
          id: row.id,
          url: row.url,
          phone: row.phone,
          title: row.title,
          excerpt: row.excerpt,
          observedAt: row.created_at.toISOString(),
        };
    });
  }
}
