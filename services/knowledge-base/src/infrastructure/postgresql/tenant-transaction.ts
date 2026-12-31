import { type Kysely, sql } from "kysely";
import type { KnowledgeScope } from "../../domain/repositories/i-knowledge-repository.ts";
import { ExternalIdSchema } from "../../domain/services/external-id.ts";
import type { DB } from "./generated/database.ts";

/** Runs the operation in one transaction that acts for the platform and the tenant, and for nobody afterwards. */
export function inScope<Result>(
  database: Kysely<DB>,
  scope: KnowledgeScope,
  operation: (transaction: Kysely<DB>) => Promise<Result>,
): Promise<Result>
{
  return database.transaction().execute(async (transaction) =>
  {
    ExternalIdSchema.parse(scope.platformId);
    ExternalIdSchema.parse(scope.tenantId);
    await sql`SELECT set_config('app.platform_id', ${scope.platformId}, true),
      set_config('app.tenant_id', ${scope.tenantId}, true)`.execute(transaction);
    return operation(transaction);
  });
}
