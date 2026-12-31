import { type Kysely, sql } from "kysely";
import type { FinanceCallScope } from "../../domain/repositories/finance/i-finance-repository.ts";
import { ExternalIdSchema } from "../../domain/services/finance/external-id.ts";
import type { DB } from "./generated/database.ts";

/**
 * Runs the operation in one transaction that acts for the platform and the agent, and for nobody afterwards. Without an
 * agent it acts for the customer as a whole, which only a function that runs with the owner's rights can reach.
 */
export function inScope<Result>(
  database: Kysely<DB>,
  scope: FinanceCallScope,
  operation: (transaction: Kysely<DB>) => Promise<Result>,
): Promise<Result>
{
  return database.transaction().execute(async (transaction) =>
  {
    ExternalIdSchema.parse(scope.platformId);
    ExternalIdSchema.parse(scope.tenantId);
    if (scope.agentId !== undefined) ExternalIdSchema.parse(scope.agentId);
    await sql`SELECT set_config('app.platform_id', ${scope.platformId}, true),
      set_config('app.tenant_id', ${scope.tenantId}, true),
      set_config('app.agent_id', ${scope.agentId ?? ""}, true)`.execute(transaction);
    return operation(transaction);
  });
}
