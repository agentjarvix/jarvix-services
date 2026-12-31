import { type Kysely, sql } from "kysely";
import type { ReminderScope } from "../../domain/repositories/reminder/i-reminder-repository.ts";
import { ExternalIdSchema } from "../../domain/services/reminder/external-id.ts";
import type { DB } from "./generated/database.ts";

/** Runs the operation in one transaction that acts for the platform, the customer and the agent, and for nobody afterwards. */
export function inScope<Result>(
  database: Kysely<DB>,
  scope: ReminderScope,
  operation: (transaction: Kysely<DB>) => Promise<Result>,
): Promise<Result>
{
  return database.transaction().execute(async (transaction) =>
  {
    ExternalIdSchema.parse(scope.platformId);
    ExternalIdSchema.parse(scope.tenantId);
    ExternalIdSchema.parse(scope.agentId);
    await sql`SELECT set_config('app.platform_id', ${scope.platformId}, true),
      set_config('app.tenant_id', ${scope.tenantId}, true),
      set_config('app.agent_id', ${scope.agentId}, true)`.execute(transaction);
    return operation(transaction);
  });
}
