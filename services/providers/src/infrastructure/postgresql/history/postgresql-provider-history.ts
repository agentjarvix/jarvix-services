import type pg from "pg";
import type {
  IProviderHistoryRepository,
  ProviderCallScope,
  ProviderCaseOwner,
  ProviderHistoryEntry,
  ProviderHistoryRead,
  ProviderHistoryScope,
  ProviderTenantScope,
} from "../../../domain/repositories/provider/i-provider-history-repository.ts";
import type {
  ProviderAnonymousCaseHistory,
  ProviderCaseHistoryContribution,
  ProviderCaseResult,
  ProviderSearchPreferences,
} from "../../../domain/repositories/provider/provider-operations.ts";

interface HistoryRow
{
  readonly provider_id: string;
  readonly result: ProviderCaseResult | null;
  readonly selected: boolean;
  readonly contact_replied: boolean | null;
  readonly contact_first_reply_minutes: number | null;
  readonly contact_outcome: string | null;
  readonly case_reference: string;
}

interface AnonymousRow
{
  readonly provider_id: string;
  readonly resolved: string;
  readonly failed: string;
  readonly closed: boolean;
}

interface PreferenceRow
{
  readonly provider_id: string;
  readonly preference: "PREFER" | "AVOID";
}

/** The history of each agent's Cases with a Provider in PostgreSQL, separated by agent with row-level security. */
export class PostgreSqlProviderHistory implements IProviderHistoryRepository
{
  constructor(private readonly pool: pg.Pool)
  {}

  /** Runs the operation in one transaction that acts for the platform and the agent, and for nobody afterwards. */
  private async inScope<Result>(
    scope: ProviderCallScope,
    operation: (client: pg.PoolClient) => Promise<Result>,
  ): Promise<Result>
  {
    const client = await this.pool.connect();
    try
    {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.platform_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.agent_id', $3, true)",
        [
          scope.platformId,
          scope.tenantId,
          scope.agentId ?? "",
        ],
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

  async record(scope: ProviderHistoryScope, entry: ProviderHistoryEntry): Promise<void>
  {
    await this.inScope(scope, async (client) =>
    {
      await client.query(
        `INSERT INTO provider_history (case_reference, provider_id, person_id, group_id, result, selected,
           contact_replied, contact_first_reply_minutes, contact_outcome)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6, false), $7, $8, $9)
         ON CONFLICT (platform_id, tenant_id, agent_id, case_reference, provider_id) DO UPDATE SET
           result = COALESCE($5, provider_history.result),
           selected = provider_history.selected OR COALESCE($6, false),
           contact_replied = CASE WHEN $7::boolean IS NULL THEN provider_history.contact_replied
             ELSE COALESCE(provider_history.contact_replied, false) OR $7::boolean END,
           contact_first_reply_minutes = COALESCE(provider_history.contact_first_reply_minutes, $8),
           contact_outcome = COALESCE($9, provider_history.contact_outcome),
           updated_at = now()`,
        [
          entry.caseReference,
          entry.providerId,
          entry.owner.kind === "PERSON" ? entry.owner.id : null,
          entry.owner.kind === "GROUP" ? entry.owner.id : null,
          entry.result ?? null,
          entry.selected ?? null,
          entry.contact?.replied ?? null,
          entry.contact?.firstReplyMinutes ?? null,
          entry.contactOutcome ?? null,
        ],
      );
    });
  }

  async read(
    scope: ProviderHistoryScope,
    requester: ProviderCaseOwner,
    groupId: string | null,
    workReference: string | null,
    memberGroupIds: readonly string[] = [],
  ): Promise<ProviderHistoryRead>
  {
    // A Group's Case weighs that Group; a personal one, every Group the requester belongs to.
    const audienceGroupIds = groupId === null ? [...memberGroupIds] : [groupId];
    return this.inScope(scope, async (client) =>
    {
      const own = await client.query<HistoryRow>(
        `SELECT provider_id, result, selected, contact_replied, contact_first_reply_minutes, contact_outcome,
             case_reference
           FROM provider_history
           WHERE (person_id = $1 AND $2 = 'PERSON') OR ($2 = 'GROUP' AND group_id = $1) OR group_id = ANY($3::text[])`,
        [requester.id, requester.kind, audienceGroupIds],
      );
      const contributions = new Map<string, ProviderCaseHistoryContribution[]>();
      const refused = new Set<string>();
      for (const row of own.rows)
      {
        contributions.set(row.provider_id, [...contributions.get(row.provider_id) ?? [], {
          ...(row.result === null ? {} : { outcome: { result: row.result } }),
          selected: row.selected,
          ...(row.contact_replied === null ? {} : {
            contact: {
              replied: row.contact_replied,
              ...(row.contact_first_reply_minutes === null
                ? {}
                : { firstReplyMinutes: row.contact_first_reply_minutes }),
            },
          }),
        }]);
        if (
          workReference !== null && row.case_reference === workReference && row.contact_outcome === "REFUSED"
        )
        {
          refused.add(row.provider_id);
        }
      }
      const anonymous = await client.query<AnonymousRow>(
        "SELECT provider_id, resolved, failed, closed FROM provider_anonymous_history($1, $2::text[])",
        [
          requester.kind === "PERSON" ? requester.id : null,
          requester.kind === "GROUP" ? [requester.id, ...audienceGroupIds] : audienceGroupIds,
        ],
      );
      const balances = new Map<string, ProviderAnonymousCaseHistory>();
      const closed: string[] = [];
      for (const row of anonymous.rows)
      {
        balances.set(row.provider_id, { resolved: Number(row.resolved), failed: Number(row.failed) });
        if (row.closed) closed.push(row.provider_id);
      }
      return {
        contributions,
        anonymous: balances,
        closedProviderIds: closed,
        refusedProviderIds: [...refused],
      };
    });
  }

  async setPreference(
    scope: ProviderHistoryScope,
    owner: ProviderCaseOwner,
    providerId: string,
    preference: "PREFER" | "AVOID" | null,
  ): Promise<void>
  {
    await this.inScope(scope, async (client) =>
    {
      if (preference === null)
      {
        await client.query(
          "DELETE FROM provider_preference WHERE owner_kind = $1 AND owner_id = $2 AND provider_id = $3",
          [owner.kind, owner.id, providerId],
        );
        return;
      }
      await client.query(
        `INSERT INTO provider_preference (owner_kind, owner_id, provider_id, preference)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (platform_id, tenant_id, agent_id, owner_kind, owner_id, provider_id)
         DO UPDATE SET preference = $4, updated_at = now()`,
        [owner.kind, owner.id, providerId, preference],
      );
    });
  }

  async preferences(
    scope: ProviderHistoryScope,
    owners: readonly ProviderCaseOwner[],
  ): Promise<ProviderSearchPreferences>
  {
    return this.inScope(scope, async (client) =>
    {
      const rows = await client.query<PreferenceRow>(
        `SELECT DISTINCT ON (provider_id) provider_id, preference FROM provider_preference
           WHERE (owner_kind, owner_id) IN (SELECT kind, id FROM unnest($1::text[], $2::text[]) AS owner(kind, id))
           ORDER BY provider_id, (preference = 'AVOID') DESC`,
        [owners.map((owner) => owner.kind), owners.map((owner) => owner.id)],
      );
      return {
        preferredProviderIds: rows.rows.filter((row) => row.preference === "PREFER").map((row) =>
          row.provider_id
        ),
        avoidedProviderIds: rows.rows.filter((row) => row.preference === "AVOID").map((row) =>
          row.provider_id
        ),
      };
    });
  }

  async erasePerson(scope: ProviderHistoryScope, personId: string): Promise<void>
  {
    await this.inScope(scope, async (client) =>
    {
      await client.query("DELETE FROM provider_history WHERE person_id = $1", [personId]);
      await client.query(
        "DELETE FROM provider_preference WHERE owner_kind = 'PERSON' AND owner_id = $1",
        [
          personId,
        ],
      );
    });
  }

  async eraseAgent(scope: ProviderHistoryScope): Promise<void>
  {
    // Each delete names the agent itself, so a connection that row level security does not bind still erases one agent.
    await this.inScope(scope, async (client) =>
    {
      await client.query(
        "DELETE FROM provider_history WHERE platform_id = $1 AND tenant_id = $2 AND agent_id = $3",
        [
          scope.platformId,
          scope.tenantId,
          scope.agentId,
        ],
      );
      await client.query(
        "DELETE FROM provider_preference WHERE platform_id = $1 AND tenant_id = $2 AND agent_id = $3",
        [
          scope.platformId,
          scope.tenantId,
          scope.agentId,
        ],
      );
      await client.query(
        "DELETE FROM neighbors_offer WHERE platform_id = $1 AND tenant_id = $2 AND agent_id = $3",
        [
          scope.platformId,
          scope.tenantId,
          scope.agentId,
        ],
      );
    });
  }

  async eraseTenant(scope: ProviderTenantScope): Promise<void>
  {
    // The function runs with the rights of the table owner, so it reaches every agent of the customer that the call's own
    // settings name, and nothing when either the platform or the customer is missing.
    await this.inScope(scope, async (client) =>
    {
      await client.query("SELECT provider_erase_tenant()");
    });
  }

  async eraseGroup(scope: ProviderHistoryScope, groupId: string): Promise<void>
  {
    await this.inScope(scope, async (client) =>
    {
      await client.query("DELETE FROM provider_history WHERE group_id = $1", [groupId]);
      await client.query(
        "DELETE FROM provider_preference WHERE owner_kind = 'GROUP' AND owner_id = $1",
        [groupId],
      );
    });
  }
}
